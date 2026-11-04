// Regression probe for config.js: the .env.local/.env bootstrap must load BEFORE
// every module server.js imports, so a REPORT_VIEWER_* flag set in the env file
// reaches even sibling modules that read config at module-evaluation time
// (notification-os.js, terminal-screen.js, …, through readRow). Parts:
//   (a) unit — loadLocalEnvFiles precedence/quoting/comment/skip semantics, injected env;
//   (b) ordering e2e — an injected env FILE (not process.env) drives an early
//       module-eval read (REPORT_VIEWER_TASKS, surfaced in /api/config) AND
//       notification-os.js's module-eval OS_LOG read, which only appends when
//       config.js loaded before it evaluated; and the SecretStore's boot step
//       (2.6a): each boot logs one value-free `[secrets] sources` line naming
//       all ten credentials, and a probe boot imports nothing (no secrets.json,
//       no import line, no secrets-imported card);
//   (c) policy — the checkout's real .env.local must NOT define any spelling
//       of a shell-env-only row (the schema's rows whose sources lack "file",
//       2.3c: PORT, STATE_DIR, MODE, LEAK_SWEEP, DEV_ALLOW_UPSTREAM, the agent
//       safety flags, the update and test seams …; .env.local is symlinked into
//       every worktree). Names only, never values.
//   (d) leakSweepEnabled truth table.
//   (e) the default-off flags (phase 0 increment 0.8): every integration and
//       host side effect is =1 opt-in on every instance, and the live check is
//       a one-way OFF wall. Each truth table has {} off on both arms and =1 on
//       (live) or on only with its seam (isolated): leakKillEnabled,
//       agentResumeAssumeYolo (0.11) and
//       reviewsCodexBypass (0.10) (no isolated requirement); the requests
//       plugin's manifest enable rule (0.9, a plugin since 3.17), the usage
//       plugin's, with its per-provider features and guards (0.8, since 3.9),
//       the window-descriptions plugin's (0.8, a describer binary; since 3.14),
//       the pr-reviews plugin's (0.8, a gh binary; since 3.15), the whatsapp
//       plugin's (liveData's fixture pair, since 3.6), the wechat plugin's (its
//       badge fixture, lsappinfo, macOS; since 3.7), the report-watcher
//       plugin's (0.12's REPORTS_DIR root; since 3.13), the ticket-worktrees
//       plugin's (=1, no isolated requirement; since 3.12), the
//       cswap-accounts plugin's (an explicit cswap path; since 3.18) and
//       the linear plugin's (liveSetting; its desktopOpen feature since 3.11,
//       the guard pinned in probe-linear-plugin) and the google plugin's
//       (liveSetting over its env-only row; since 3.10). No desktop open is
//       config.js's now: Notion's is the notion plugin's guard (3.8,
//       probe-notion-links), Slack's the slack plugin's desktopOpen (3.20b,
//       probe-slack-features); sleepInhibitorMode
//       (off|ac|display, live only); agentStopClassifier (english|off, 3.23)
//       and its constant through a real import; agents.stateMode (4.26) through
//       a real import's live() (either spelling in any case, junk invalid, an
//       env file's line file-forbidden, a settings value, the env over it, a
//       blank env pinning the default, no creation of the key); the new names' canonical
//       spelling through the loader; and a real import's constants on the live arm
//       (the owner's keys: all on; none: all off) and the isolated arm.
//   (f) mirrorDemandHoldMs truth table (item 10b's kill switch).
//   (g) the launchers' isolation (structural since 2.11): dev.sh pins
//       SCRIPTORIUM_MODE=dev, probe-lib and the requests plugin's server boot
//       pin probe, and no launcher sets a credential name to a non-empty value
//       (a dev or probe instance never reads an env file's credential, and the
//       upstream guard refuses a non-loopback target; the boots in (l) pin it).
//   (h) the child-process env (phase 0 increment 0.4, schema-derived since
//       2.4a): loadLocalEnvFiles reports the keys it filled; config/child-env.js
//       childEnv's truth table for a terminal (the schema's credential rows, a
//       name only the env-file layer has unless terminal.passEnv lists it,
//       PORT/REPORTS_DIR, inherited REPORT_VIEWER_*/SCRIPTORIUM_*, npm's
//       lifecycle env only when npm started the server, overrides win);
//       scrubNpmPath; config.js exports no Connect env file any more (2.6b:
//       ENV_LOCAL_FILE, envLocalFilePath, SLACK_ENV_FILE; Connect writes
//       secrets.json) and none of phase 0's child-env names (2.4a:
//       childProcessEnv, scrubNpmPath, APP_SECRET_ENV_KEYS, ENV_FILE_KEYS).
//       That the env files fill nothing into process.env (2.12) is read off a
//       child's process.env (the names a config.js import added: none).
//   (i) ptyhostSockDir truth table (the 103-byte socket budget, the /tmp alias
//       form, an exactly-103-byte path), and probe-lib's mirror of it agreeing.
//   (j) the agent binaries (phase 0 increment 0.7a): resolveExecutable's truth
//       table (env overrides and their aliases, PATH before the known dirs, a
//       foreign generated bin dir skipped, "" when missing), Cursor's
//       ~/.local/bin/agent preference, the REPORT_VIEWER_AGENT_SEARCH_DIRS seam
//       (isolated only; the live arm ignores it), and the exports a real import
//       of config.js computes.
//   (k) the SCRIPTORIUM_ alias layer (phase 1 increment 1.1; since 2.12 the
//       loader's, with no fold): resolveConfig over a launched env (a canonical
//       name alone reaches ENV's internal key, equal spellings are silent, an
//       isolation key that differs throws naming both and no value, elsewhere
//       the canonical value wins with a conflict diagnostic); launchedText;
//       the probe's own config.js import only removes credential and instance
//       names from process.env; loadLocalEnvFiles's precedence matrix
//       (shell/file x canonical/legacy, either spelling in the shell beats
//       either in a file) and a file that sets both spellings; a static check
//       that no server module reads the canonical prefix off an env; a real
//       import (canonical shell names and file lines reach the exports, the
//       launched names stay as launched, a conflict fails the import); and an
//       e2e boot whose canonical env name and canonical env-file line reach
//       /api/config.
//   (l) the instance mode (phase 1 increment 1.3; structural since 2.11):
//       resolveInstanceMode's truth table (MODE unset/""/primary/dev/probe/
//       invalid x a linked worktree or a clone: an explicit mode wins, unset is
//       dev in a linked worktree and primary elsewhere, an invalid value is
//       dev/invalid with one warning that never echoes it; an env file's
//       primary is invalid), leakSweepDefault (explicit or inferred: primary
//       only; invalid: the default state dir), the boot line, the upstream
//       guard's warning and Connect refusal, dropInstanceEnvKeys, and real
//       imports in a child process: the constants on each arm (the clone arm
//       pins SCRIPTORIUM_TEST_ASSUME_CLONE=1), DEV_ALLOW_UPSTREAM, INSTANCE_ENV
//       frozen, both spellings of MODE gone from process.env and from an
//       implicitly inheriting grandchild. Then five boots: unset in a clone
//       (primary, first run), unset in a worktree (dev), a dev boot whose env
//       file holds a credential (none, file-forbidden), a dev boot with a
//       process credential and a non-loopback base (suppressed; process with
//       DEV_ALLOW_UPSTREAM=1), and a probe boot with a stored credential and a
//       non-loopback relay (refused). The (b) boot pins /api/config's
//       `instance` and the one `[boot] instance` line of a probe server. The
//       service label (phase 1 increment 1.5): parseServiceLabel's table, and
//       real imports: the shell beats an env file (either spelling), a file's
//       line is read, an invalid value is local.scriptorium with one warning,
//       and no spelling survives in process.env, a grandchild or the env-file
//       fill.
//   (m) the default project dir (phase 1 increment 1.6), by real imports in a
//       child process: unset is the home dir; set (either spelling, in the
//       shell or an env file, the shell first; "" is unset) it is resolved;
//       the default FILE_ROOTS hold it only when it is set and exists; and
//       both spellings are gone from process.env and a grandchild (an env-file
//       line never fills one back).
//   (n) the terminal locale and the day start (phase 1 increment 1.7):
//       resolveTerminalLocale's truth table (the row when set non-blank, as
//       given; else LC_ALL, then LANG, the first ending in UTF-8 or utf8; a
//       non-UTF-8 one skipped; else en_US.UTF-8), and real imports in a child
//       process: TERMINAL_LOCALE from the launched env only (an env file's
//       row line counts, its LANG/LC_ALL never), either spelling of the row;
//       DAY_START_HOUR unset 0, either spelling, the shell over a file, past
//       23 clamped and a non-number the default, each warned; nothing filled
//       into process.env. The (b) boot serves /api/config.dayStartHour as
//       probe-lib's pinned 4, the alias boot a canonical 7.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  check, finish, bootProbeServer, freePort, probeSockBudget, sleep, spawnProbeServer, stateTokenHeaders, tmpDir, waitForProbeServer,
} from "./probe-lib.mjs";
import { envView, resolveConfig } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { rowSpellings } from "./env-reference.mjs";
import { credentialSpellings } from "../config/secrets.js";
import { emit } from "./notif-probe-lib.mjs";
import { SERVER_GLOBS, listFiles, modulePath } from "./source-globs.mjs";
import { loadPlugins } from "./plugins-index.mjs";
import { pluginStates, settingsAdapter } from "./plugin-state-dryrun.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// What config.js hands a rule since 2.12 (no alias fold): a launched env
// resolved by the loader, under ENV's internal names (load.js envView).
const sameJson = (got, want) => JSON.stringify(got) === JSON.stringify(want);
const resolvedEnv = (env) => envView(SCHEMA, resolveConfig({ processEnv: env, schema: SCHEMA, mode: "primary" }));
// The names a child's config.js import added to process.env (none since 2.12
// deleted the env-file fill and the alias fold): ENV_FILL_BEFORE runs before the
// import, and ENV_FILL_EXPR is then those names, sorted.
const ENV_FILL_BEFORE = "const envBefore = new Set(Object.keys(process.env));\n";
const ENV_FILL_EXPR = "Object.keys(process.env).filter((k) => !envBefore.has(k)).sort()";

async function main() {
  const tmp = tmpDir("config-env", { reap: true });

  // Point the bootstrap at an EMPTY file before importing config.js, so importing
  // it here does not slurp the checkout's real .env.local into this probe's
  // process.env (which bootProbeServer would then spread into the e2e server).
  // Doubles as coverage of the REPORT_VIEWER_ENV_FILES probe seam.
  const emptyEnvFile = path.join(tmp, "empty.env");
  fsSync.writeFileSync(emptyEnvFile, "# nothing here\n");
  process.env.REPORT_VIEWER_ENV_FILES = emptyEnvFile;
  // What the import does to process.env (2.12: it only removes credential and
  // instance names; nothing is added, folded or changed).
  const envAtImport = { ...process.env };
  const {
    loadLocalEnvFiles, leakSweepEnabled,
    leakKillEnabled, sleepInhibitorMode,
    agentResumeAssumeYolo, reviewsCodexBypass, agentStopClassifier,
    defaultWorkspacesRoot, realpathNearestSync, reportsConfig, codexDefaults,
    mirrorDemandHoldMs,
    ptyhostSockDir, PTYHOST_SOCK_DIR, PTYHOST_DIR, STATE_DIR,
    resolveExecutable, resolveAgentBinaries, agentSearchDirs, isGeneratedBinDir, isExecutableFile,
    agentBinariesLogLine, AGENT_BIN_ENV_KEYS,
    launchedText, instanceEnvSpellings, ENV_ALIAS_ISOLATION_KEYS,
    resolveInstanceMode, INSTANCE_MODES, INSTANCE_ENV, dropInstanceEnvKeys, leakSweepDefault,
    instanceModeLogLine, upstreamRefusedWarning, upstreamRefusal,
    parseServiceLabel, DEFAULT_SERVICE_LABEL,
    resolveTerminalLocale, DEFAULT_TERMINAL_LOCALE,
  } = await import("../config.js");
  const changedByImport = Object.keys({ ...envAtImport, ...process.env }).filter((key) => process.env[key] !== envAtImport[key]);
  const scrubbable = new Set([...credentialSpellings(SCHEMA), ...instanceEnvSpellings()]);

  // --- (a) unit -------------------------------------------------------------
  const unitFile = path.join(tmp, "unit.env");
  fsSync.writeFileSync(
    unitFile,
    [
      "# a comment",
      "",
      "PRESET=fromfile",
      "PRESET_EMPTY=fromfile",
      "PLAIN=bare",
      'DQUOTED="double"',
      "SQUOTED='single'",
      "PADDED_VAL=  padded  ",
      "SPACED KEY=nope",
      "not a valid line",
      // The comment rule (phase 0 increment 0.13).
      "COMMENT_ONLY=   # Linear personal API key",
      "HASH_AFTER_SPACE=a #b",
      "HASH_INSIDE=a#b",
      'QUOTED_HASH="a #b"',
      'QUOTED_THEN_COMMENT="a #b"   # note',
    ].join("\n"),
  );
  const env = { PRESET: "preset", PRESET_EMPTY: "" };
  const filledKeys = loadLocalEnvFiles([unitFile], env);
  check(
    "loadLocalEnvFiles returns exactly the keys it filled (never a preset one)",
    JSON.stringify([...filledKeys].sort()) === JSON.stringify([
      "COMMENT_ONLY", "DQUOTED", "HASH_AFTER_SPACE", "HASH_INSIDE", "PADDED_VAL", "PLAIN", "QUOTED_HASH", "QUOTED_THEN_COMMENT",
      "SQUOTED",
    ]),
    JSON.stringify([...filledKeys]),
  );
  check("the config.js import adds or changes no process.env name; it only removes credential and instance spellings (2.12)",
    changedByImport.every((key) => !(key in process.env) && scrubbable.has(key)), JSON.stringify(changedByImport));
  check("preset key not overridden", env.PRESET === "preset", env.PRESET);
  check("preset empty-string not overridden", env.PRESET_EMPTY === "", JSON.stringify(env.PRESET_EMPTY));
  check("plain value loaded", env.PLAIN === "bare", env.PLAIN);
  check("double-quotes stripped", env.DQUOTED === "double", env.DQUOTED);
  check("single-quotes stripped", env.SQUOTED === "single", env.SQUOTED);
  check("value whitespace trimmed", env.PADDED_VAL === "padded", JSON.stringify(env.PADDED_VAL));
  check("KEY=   # note reads as \"\" (a leading # starts a comment)", env.COMMENT_ONLY === "", JSON.stringify(env.COMMENT_ONLY));
  check("KEY=a #b reads as a (a # after whitespace starts a comment)", env.HASH_AFTER_SPACE === "a",
    JSON.stringify(env.HASH_AFTER_SPACE));
  check("KEY=a#b keeps the # (no whitespace before it)", env.HASH_INSIDE === "a#b", JSON.stringify(env.HASH_INSIDE));
  check('KEY="a #b" keeps the quoted #', env.QUOTED_HASH === "a #b", JSON.stringify(env.QUOTED_HASH));
  check('KEY="a #b"   # note: the quoted value, comment cut', env.QUOTED_THEN_COMMENT === "a #b",
    JSON.stringify(env.QUOTED_THEN_COMMENT));
  // Faithful to the moved parser: a space before `=` fails the key regex, so the
  // line is skipped entirely (not silently rekeyed).
  check(
    "comment + blank + malformed lines skipped",
    !("SPACED" in env) && !("SPACED KEY" in env) && !("not" in env),
  );

  let warned = 0;
  const log = {
    warn() {
      warned += 1;
    },
  };
  loadLocalEnvFiles([path.join(tmp, "does-not-exist.env")], {}, log);
  check("ENOENT tolerated silently", warned === 0);
  loadLocalEnvFiles([tmp], {}, log); // a directory -> EISDIR (non-ENOENT)
  check("non-ENOENT read warns via injected log", warned === 1, `warned=${warned}`);

  // --- (b) ordering e2e -----------------------------------------------------
  delete process.env.REPORT_VIEWER_ENV_FILES; // let bootProbeServer's extraEnv own it
  const osLog = path.join(tmp, "os.log");
  const e2eEnvFile = path.join(tmp, "e2e.env");
  const CONFIG_VALUE_SENTINEL = "probe-sentinel-7";
  fsSync.writeFileSync(
    e2eEnvFile,
    [
      "REPORT_VIEWER_TASKS=1",
      "REPORT_VIEWER_NOTIF=1",
      "REPORT_VIEWER_NOTIF_TEST=1",
      "REPORT_VIEWER_NOTIF_OS=0",
      `REPORT_VIEWER_NOTIF_OS_LOG=${osLog}`,
      // Phase 2 2.3b: lines the loader does not use as written. An unknown
      // name, an invalid int and a removed name each log one [config] warn and
      // join ONE config-diagnostics card; the REPORT_VIEWER_ aliases above only
      // feed the aggregated deprecated-alias info line.
      "SCRIPTORIUM_PROBE_NOT_A_SETTING=1",
      `SCRIPTORIUM_FOOTER_ROWS=${CONFIG_VALUE_SENTINEL}`,
      "REPORT_VIEWER_DOORDASH=1",
      "",
    ].join("\n"),
  );
  // The default-off flags (phase 0 increment 0.8) are blanked, as on a
  // stranger's install, so an inherited shell line can't turn one on; two get
  // =1 without their seam, to show the isolated wall and its log reason.
  const harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_ENV_FILES: e2eEnvFile,
      ...Object.fromEntries([
        "PR_REVIEWS", "WINDOW_DESCRIPTIONS", "NOTION_DESKTOP_OPEN", "LINEAR_DESKTOP_OPEN",
        "CLAUDE_ACCOUNTS", "CLAUDE_USAGE", "CURSOR_USAGE", "CODEX_LIVE_USAGE", "LEAK_KILL",
        "SLEEP_INHIBITOR", "TICKET_WORKTREES",
      ].map((name) => [`REPORT_VIEWER_${name}`, ""])),
      REPORT_VIEWER_WECHAT: "1",
      REPORT_VIEWER_WECHAT_FIXTURE: "",
      REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1",
      // No workspaces or reports root, as on a stranger's install ("" = unset).
      REPORT_VIEWER_WORKSPACES_DIR: "",
      REPORTS_DIR: "",
    },
  });
  try {
    const config = await (await fetch(`http://127.0.0.1:${harness.port}/api/config`)).json();
    check("early module-eval read honored env FILE (tasks:true)", config.tasks === true, JSON.stringify(config.tasks));
    // The day start (1.7): bootProbeServer pins SCRIPTORIUM_DAY_START_HOUR=4.
    check("/api/config dayStartHour is the env's day start (probe-lib's pinned 4), a number", config.dayStartHour === 4,
      JSON.stringify(config.dayStartHour));
    // The instance mode (1.3): bootProbeServer pins SCRIPTORIUM_MODE=probe.
    check(
      "/api/config instance is {mode:probe, source:env, reason:SCRIPTORIUM_MODE=probe}",
      JSON.stringify(config.instance) === JSON.stringify({ mode: "probe", source: "env", reason: "SCRIPTORIUM_MODE=probe" }),
      JSON.stringify(config.instance),
    );
    const instanceLines = harness.logs().split("\n").filter((line) => line.startsWith("[boot] instance "));
    check(
      "boot logs exactly one `[boot] instance mode=probe source=env port=<port>` line",
      instanceLines.length === 1 && instanceLines[0] === `[boot] instance mode=probe source=env port=${harness.port}`,
      instanceLines.join(" | "),
    );

    // The env file's unusable lines (2.3b): one [config] warn line each, the
    // aliases folded into one info line, and ONE config-diagnostics system card
    // naming the three, never a value.
    const configLines = harness.logs().split("\n").filter((line) => line.startsWith("[config] "));
    for (const want of [
      "[config] warn unknown SCRIPTORIUM_PROBE_NOT_A_SETTING source=file",
      "[config] warn invalid terminal.footerRows source=file",
      "[config] warn removed removed.doordash source=file",
    ]) {
      check(`boot logs \`${want}\``, configLines.filter((line) => line.startsWith(want)).length === 1, configLines.join(" | ").slice(0, 600));
    }
    check(
      "no other [config] warn line (bootProbeServer's SCRIPTORIUM_CURSOR_PLUGIN blank is a wire name's twin, not unknown)",
      configLines.filter((line) => line.startsWith("[config] warn ")).length === 3,
      configLines.join(" | ").slice(0, 600),
    );
    check(
      "the REPORT_VIEWER_ aliases log one aggregated deprecated-alias info line and no per-name line",
      configLines.filter((line) => line.startsWith("[config] info deprecated-alias ")).length === 1
        && !configLines.some((line) => line.includes("REPORT_VIEWER_TASKS")),
      configLines.join(" | ").slice(0, 600),
    );
    const systemCards = ((await (await fetch(`http://127.0.0.1:${harness.port}/api/notifications?source=system`)).json())
      .notifications || []).filter((card) => card.id.startsWith("system:config-"));
    const configCard = systemCards[0];
    check(
      "exactly one config-diagnostics card (system:config-diagnostics, action priority) for the three lines",
      systemCards.length === 1 && configCard.id === "system:config-diagnostics" && configCard.priority === "action"
        && configCard.title === "3 env file lines are not used as written",
      JSON.stringify(systemCards).slice(0, 600),
    );
    check(
      "the card names each line's code and name, and not the alias",
      ["unknown SCRIPTORIUM_PROBE_NOT_A_SETTING", "invalid SCRIPTORIUM_FOOTER_ROWS", "removed REPORT_VIEWER_DOORDASH"]
        .every((item) => configCard?.body?.includes(item)) && !configCard?.body?.includes("REPORT_VIEWER_TASKS"),
      configCard?.body,
    );
    check(
      "neither the card nor the log echoes a value",
      !JSON.stringify(configCard ?? {}).includes(CONFIG_VALUE_SENTINEL) && !harness.logs().includes(CONFIG_VALUE_SENTINEL),
    );

    // The SecretStore's boot step (2.6a, config.js commitBoot): one `[secrets]
    // sources` line, every credential in schema order (the store-only Gmail
    // refresh token last), names and sources only. No credential reaches this
    // server: this process's own config.js import dropped every credential name
    // from its env, probe-lib blanks none (2.11: a probe reads no env file
    // credential and the upstream guard refuses the real upstreams) and the env
    // file has no credential line: every source is none.
    const SECRETS_PREFIX = "[secrets] sources ";
    const secretsLines = (text) => text.split("\n").filter((line) => line.startsWith(SECRETS_PREFIX));
    const probeSources = [
      ["slack.appToken", "none"], ["slack.relayToken", "none"], ["slack.relayUrl", "none"],
      ["slack.userToken", "none"], ["linear.apiKey", "none"], ["google.clientId", "none"],
      ["google.clientSecret", "none"], ["anthropic.adminKey", "none"], ["anthropic.costWorkspaceId", "none"],
      ["google.refreshToken", "none"],
    ];
    const wantSecretsLine = `${SECRETS_PREFIX}${probeSources.map(([key, source]) => `${key}=${source}`).join(" ")}`;
    const firstSecretsLines = secretsLines(harness.logs());
    const pairs = (firstSecretsLines[0] || "").slice(SECRETS_PREFIX.length).split(" ");
    check(
      "boot logs exactly one `[secrets] sources` line naming the ten credentials in order, each with a source word",
      firstSecretsLines.length === 1
        && pairs.every((pair) => /^[a-zA-Z.]+=(suppressed|process|file|store|none)$/.test(pair))
        && JSON.stringify(pairs.map((pair) => pair.split("=")[0])) === JSON.stringify(probeSources.map(([key]) => key)),
      firstSecretsLines.join(" | ").slice(0, 600),
    );
    check(
      "a probe boot's sources: every credential none (no launcher blank, no store, no env-file line)",
      firstSecretsLines[0] === wantSecretsLine,
      firstSecretsLines.join(" | ").slice(0, 600),
    );
    // The 0/1 flags would match any digit; the path and the sentinel are distinctive.
    const e2eValues = fsSync.readFileSync(e2eEnvFile, "utf8").split("\n")
      .map((line) => line.slice(line.indexOf("=") + 1)).filter((value) => value.length > 1);
    check(
      `the [secrets] sources line carries none of the env file's values (${e2eValues.length} checked)`,
      e2eValues.length >= 2 && firstSecretsLines.length === 1 && e2eValues.every((value) => !firstSecretsLines[0].includes(value)),
    );
    // Probe mode never imports: no secrets.json (nor its tmp sibling), and the
    // import's log line (imported or skipped) is the primary's only.
    const secretsFiles = fsSync.readdirSync(harness.stateDir).filter((name) => name.includes("secrets"));
    check(
      "a probe boot leaves no secrets.json in its state dir and logs no `[secrets] import` line",
      secretsFiles.length === 0 && !harness.logs().split("\n").some((line) => line.startsWith("[secrets] import")),
      `${secretsFiles.join(", ")} ${harness.logs().split("\n").filter((line) => line.startsWith("[secrets] import")).join(" | ")}`,
    );
    const secretsCards = ((await (await fetch(`http://127.0.0.1:${harness.port}/api/notifications?source=system`)).json())
      .notifications || []).filter((card) => card.id === "system:secrets-imported" || card.id.startsWith("system:state-file:secrets"));
    check(
      "a probe boot raises no system:secrets-imported card (nor a secrets.json state-file card)",
      secretsCards.length === 0,
      JSON.stringify(secretsCards.map((card) => card.id)),
    );

    // The feature report (server.js featureReport): one stable key set, the
    // top-level FE flags mirrored, and one boot line giving each key a reason.
    const FEATURE_KEYS = [
      "requests", "prReviews", "reviewsCodexBypass", "resumeAssumeYolo", "agentFork",
      "whatsapp", "wechat", "tasks", "windowDescriptions",
      "slackDesktopOpen", "notionDesktopOpen", "linearDesktopOpen", "claudeAccounts",
      "cursorHooks", "claudeUsage", "cursorUsage", "codexLiveUsage",
      "leakSweep", "leakKill", "sleepInhibitor", "ticketWorktrees", "reportWatch",
      "codexEffort", "codexLegacyOverrides", "codexModel", "workspacesRoot", "reportsRoot",
    ];
    const featureKeys = Object.keys(config.features || {});
    check(
      "/api/config features carries exactly the feature key set, in order",
      JSON.stringify(featureKeys) === JSON.stringify(FEATURE_KEYS),
      JSON.stringify(featureKeys),
    );
    check("features.agentFork lists the providers the Fork button serves",
      config.features?.agentFork === "claude,codex", JSON.stringify(config.features?.agentFork));
    check(
      "the four top-level FE flags stay, and features mirrors them",
      ["tasks", "whatsapp", "wechat", "webglTerminals"].every((key) => typeof config[key] === "boolean")
        && ["tasks", "whatsapp", "wechat"].every((key) => config.features?.[key] === config[key]),
    );
    check(
      "an isolated instance with no flags reports every default-off feature off (a =1 without its seam included)",
      [
        "requests", "prReviews", "whatsapp", "wechat", "windowDescriptions", "slackDesktopOpen",
        "notionDesktopOpen", "linearDesktopOpen", "claudeAccounts", "claudeUsage", "cursorUsage", "codexLiveUsage",
        "leakSweep", "leakKill", "ticketWorktrees",
      ].every((key) => config.features?.[key] === false) && config.features?.sleepInhibitor === "off",
      JSON.stringify(config.features),
    );
    const featureLines = harness.logs().split("\n").filter((line) => line.startsWith("[features] "));
    const featureLine = featureLines[0] || "";
    check(
      "boot logs one [features] line with a reason for every key",
      featureLines.length === 1 && FEATURE_KEYS.every((key) => new RegExp(`(^| )${key}=[^ ]+\\([a-z0-9=-]+\\)( |$)`).test(featureLine.slice(11))),
      featureLine.slice(0, 400),
    );
    check(
      "the log's reasons name the env file's =1, the off default and the wall that keeps an isolated =1 off",
      featureLine.includes(" tasks=on(env=1) ") && featureLine.includes(" whatsapp=off(default) ")
        && featureLine.includes(" prReviews=off(default) ")
        && featureLine.includes(` wechat=off(${process.platform === "darwin" ? "no-fixture" : "plugin-unavailable"}) `)
        && featureLine.includes(` slackDesktopOpen=off(${process.platform === "darwin" ? "isolated" : "platform"}) `)
        && featureLine.includes(" sleepInhibitor=off(default) "),
      featureLine.slice(0, 600),
    );
    // Phase 0 increment 0.7c: probe-lib blanks the owner's Codex preferences,
    // so a probe server reports the stock Codex defaults.
    check(
      "features.codexEffort/codexLegacyOverrides/codexModel are the stock defaults on a probe server",
      config.features?.codexEffort === null && config.features?.codexLegacyOverrides === false && config.features?.codexModel === null &&
        featureLine.includes(" codexEffort=null(default) ") && featureLine.includes(" codexLegacyOverrides=off(default) ") &&
        featureLine.includes(" codexModel=null(default) "),
      `${JSON.stringify([config.features?.codexEffort, config.features?.codexLegacyOverrides, config.features?.codexModel])} ${featureLine.slice(-300)}`,
    );
    // Phase 0 increment 0.11: probe-lib blanks the owner's resume flag, so a
    // probe server resumes an unrecorded permission mode in ask mode.
    check(
      "features.resumeAssumeYolo is the real flag: off(default) on a probe server",
      config.features?.resumeAssumeYolo === false && featureLine.includes(" resumeAssumeYolo=off(default) "),
      `${config.features?.resumeAssumeYolo} ${featureLine.slice(0, 200)}`,
    );
    // Phase 0 increment 0.12: with neither root set, a probe server's state dir
    // (outside the checkout) holds its workspaces, and there is no report
    // watcher: nothing lands in the real home's ~/src.
    check(
      "workspacesRoot: an unset WORKSPACES_DIR on a probe server is <stateDir>/workspaces, outside the checkout",
      config.features?.workspacesRoot === path.resolve(harness.stateDir, "workspaces") &&
        path.relative(ROOT_DIR, config.features.workspacesRoot).startsWith(".."),
      String(config.features?.workspacesRoot),
    );
    check(
      "reportsRoot: an empty REPORTS_DIR is no root and no watcher (reportsRoot null, reportWatch off)",
      config.features?.reportsRoot === null && config.features?.reportWatch === false &&
        featureLine.includes(" reportWatch=off(default) ") && featureLine.includes(" reportsRoot=null(default)"),
      `${config.features?.reportsRoot} ${config.features?.reportWatch}`,
    );
    // Phase 0 increment 0.9: probe-lib blanks the owner's console flag, so a
    // probe server mounts no Requests console (probe-requests-reap-orphans
    // pins the routes' 404s).
    // Phase 0 increment 0.10: probe-lib blanks the owner's Reviews flag, so a
    // probe server launches review Codex sandboxed.
    check(
      "features.reviewsCodexBypass is the real flag: off(default) on a probe server",
      config.features?.reviewsCodexBypass === false && featureLine.includes(" reviewsCodexBypass=off(default) "),
      `${config.features?.reviewsCodexBypass} ${featureLine.slice(0, 200)}`,
    );
    check(
      "features.requests is the real flag: off(default) on a probe server",
      config.features?.requests === false && featureLine.startsWith("[features] requests=off(default) "),
      `${config.features?.requests} ${featureLine.slice(0, 200)}`,
    );

    // Emit an `action` notification (no focused tab) -> the server fires an OS
    // notification -> notification-os.js appends to OS_LOG. That OS_LOG value came
    // ONLY from the env file, and notification-os.js reads it at module-evaluation
    // time, so a non-empty log proves config.js loaded before it evaluated. If the
    // ordering fix regressed, NOTIF_TEST would be false too and the emit would 404.
    await emit(harness.port, [
      { localId: "cfg", type: "x", ts: 1000, title: "action", priority: "action" },
    ]);
    let fired = false;
    for (let i = 0; i < 60; i += 1) {
      try {
        if (fsSync.readFileSync(osLog, "utf8").trim()) {
          fired = true;
          break;
        }
      } catch {
        /* not written yet */
      }
      await sleep(50);
    }
    check("module-eval OS_LOG read honored env FILE (ESM-first)", fired);

    // ...and the owner's plist lines (0.11, 0.9, 0.10), in their canonical spelling,
    // turn them on: each feature row reports the flag its code reads, and the
    // owner's /api/config keeps features.requests true (only the reason moved).
    // The env file loses its three unusable lines first: this boot is clean, so
    // it resolves the config-diagnostics card the first boot raised (2.3b).
    fsSync.writeFileSync(e2eEnvFile, fsSync.readFileSync(e2eEnvFile, "utf8").split("\n")
      .filter((line) => !/^(SCRIPTORIUM_PROBE_NOT_A_SETTING|SCRIPTORIUM_FOOTER_ROWS|REPORT_VIEWER_DOORDASH)=/.test(line)).join("\n"));
    const firstBootLogLength = harness.logs().length;
    await harness.restart({ SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: "1", SCRIPTORIUM_REQUESTS: "1", SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "1" });
    const cleanCards = ((await (await fetch(`http://127.0.0.1:${harness.port}/api/notifications?source=system`)).json())
      .notifications || []).filter((card) => card.id === "system:config-diagnostics");
    check(
      "a clean boot resolves the card an earlier boot raised and logs no [config] warn",
      cleanCards.every((card) => card.state === "resolved-upstream")
        && !harness.logs().slice(firstBootLogLength).includes("[config] warn"),
      `${JSON.stringify(cleanCards.map((card) => card.state))} ${harness.logs().slice(firstBootLogLength).split("\n").filter((line) => line.startsWith("[config] warn")).join(" | ").slice(0, 600)}`,
    );
    // commitBoot runs once per process: the restarted server logs its own line.
    const restartSecretsLines = secretsLines(harness.logs().slice(firstBootLogLength));
    check(
      "the restarted boot logs its own `[secrets] sources` line, exactly once, with the same sources",
      restartSecretsLines.length === 1 && restartSecretsLines[0] === wantSecretsLine,
      restartSecretsLines.join(" | ").slice(0, 600),
    );
    const ownerConfig = await (await fetch(`http://127.0.0.1:${harness.port}/api/config`)).json();
    const ownerFeatureLine = harness.logs().split("\n").filter((line) => line.startsWith("[features] ")).at(-1) || "";
    check(
      "features.resumeAssumeYolo: SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO=1 boots on(env=1)",
      ownerConfig.features?.resumeAssumeYolo === true && ownerFeatureLine.includes(" resumeAssumeYolo=on(env=1) "),
      `${ownerConfig.features?.resumeAssumeYolo} ${ownerFeatureLine.slice(0, 200)}`,
    );
    check(
      "features.reviewsCodexBypass: SCRIPTORIUM_REVIEWS_CODEX_BYPASS=1 boots on(env=1)",
      ownerConfig.features?.reviewsCodexBypass === true && ownerFeatureLine.includes(" reviewsCodexBypass=on(env=1) "),
      `${ownerConfig.features?.reviewsCodexBypass} ${ownerFeatureLine.slice(0, 200)}`,
    );
    check(
      "features.requests: SCRIPTORIUM_REQUESTS=1 boots on(env=1)",
      ownerConfig.features?.requests === true && ownerFeatureLine.startsWith("[features] requests=on(env=1) "),
      `${ownerConfig.features?.requests} ${ownerFeatureLine.slice(0, 200)}`,
    );
  } finally {
    await harness.shutdown();
  }

  // --- (c) policy: real .env.local must not carry worktree-unsafe keys ------
  // The list is the schema's (2.3c): every spelling of each input row whose
  // sources lack "file" (PORT, STATE_DIR, MODE, LEAK_SWEEP, DEV_ALLOW_UPSTREAM,
  // the agent safety flags, npm run update's seams, the test seams …), both
  // prefixes included: config.js reads a SCRIPTORIUM_ line exactly like its
  // REPORT_VIEWER_ twin (increment 1.1). Since 2.11 WHATSAPP and REQUESTS are
  // file-sourced on the primary only (their integration rows' fileModes), and
  // ALLOW_LIVE_SLACK is removed.
  const shellOnlyRows = SCHEMA.filter((row) => !row.wire && !row.removed && !(row.sources || []).includes("file"));
  const forbidden = [...new Set(shellOnlyRows.flatMap((row) => rowSpellings(row)))].sort();
  // The names this list held by hand before 2.3c stay in it, whatever a row edit does.
  {
    const pinned = ["PORT", ...["STATE_DIR", "LEAK_SWEEP", "DEV_ALLOW_UPSTREAM", "REVIEWS_CODEX_BYPASS", "AGENT_RESUME_ASSUME_YOLO",
      "MODE", "UPDATE_NPM", "UPDATE_RESTART"].flatMap((s) => [`REPORT_VIEWER_${s}`, `SCRIPTORIUM_${s}`])];
    const dropped = pinned.filter((name) => !forbidden.includes(name));
    check(`policy: the schema's shell-env-only list (${forbidden.length} spellings) keeps the ${pinned.length} names once kept by hand`,
      dropped.length === 0, dropped.join(", "));
  }
  const envFileKeyNames = (content) => {
    const keys = new Set();
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
      if (m) keys.add(m[1]);
    }
    return keys;
  };
  // Negative self-test: the canonical spelling and MODE are caught too.
  {
    const fixtureKeys = envFileKeyNames("# SCRIPTORIUM_LEAK_SWEEP=1\nSCRIPTORIUM_STATE_DIR=/tmp/x\nREPORT_VIEWER_MODE=dev\nSCRIPTORIUM_TASKS=1\n");
    const caught = forbidden.filter((k) => fixtureKeys.has(k));
    check(
      "policy fixture: a SCRIPTORIUM_ shell-only key and REPORT_VIEWER_MODE are caught (a comment and a free key are not)",
      caught.length === 2 && caught.includes("SCRIPTORIUM_STATE_DIR") && caught.includes("REPORT_VIEWER_MODE"),
      caught.join(", "),
    );
    // npm run update's seams (5.10c), both spellings: pinned here, since a
    // clean .env.local alone would pass with them dropped from the list.
    const seams = ["SCRIPTORIUM_UPDATE_NPM", "REPORT_VIEWER_UPDATE_NPM", "SCRIPTORIUM_UPDATE_RESTART", "REPORT_VIEWER_UPDATE_RESTART"];
    const seamKeys = envFileKeyNames(seams.map((name) => `${name}=/var/empty/fake\n`).join(""));
    const seamsCaught = forbidden.filter((k) => seamKeys.has(k));
    check(
      "policy fixture: the npm run update seams are caught in both spellings",
      seamsCaught.length === seams.length && seams.every((name) => seamsCaught.includes(name)),
      seamsCaught.join(", "),
    );
  }
  let present = [];
  try {
    const keys = envFileKeyNames(fsSync.readFileSync(path.join(ROOT_DIR, ".env.local"), "utf8"));
    present = forbidden.filter((k) => keys.has(k));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // No .env.local in this checkout — nothing to police.
  }
  check(
    `.env.local defines no worktree-unsafe keys, in either spelling (${forbidden.length} names)${present.length ? ` (found: ${present.join(", ")})` : ""}`,
    present.length === 0,
  );

  // --- (d) leakSweepEnabled truth table --------------------------------------
  // The ONLY pin of the default-state-dir arm: probe-runaway-kill forces
  // REPORT_VIEWER_LEAK_SWEEP=1, so it exercises the "1" arm e2e and never this one.
  check('leakSweepEnabled("1", false) === true (force on)', leakSweepEnabled("1", false) === true);
  check('leakSweepEnabled("0", true) === false (force off beats default dir)', leakSweepEnabled("0", true) === false);
  check('leakSweepEnabled("", true) === true (default state dir)', leakSweepEnabled("", true) === true);
  check('leakSweepEnabled("", false) === false (non-default dir, no force)', leakSweepEnabled("", false) === false);

  // --- (l) the instance mode (phase 1 increment 1.3; structural since 2.11) ----
  // primary | dev | probe. An explicit, valid SCRIPTORIUM_MODE wins wherever it
  // runs; unset (or "") follows the checkout: a linked git worktree (its .git is
  // a file) is dev, anything else primary. Any other value is dev with source
  // "invalid" and a warning naming the key, never the value (fail closed, no
  // crash). gitIsFile is injected: the table never touches the disk.
  {
    const INVALID_SENTINEL = "primray-sentinel-7";
    const INFERRED_PRIMARY = "SCRIPTORIUM_MODE unset, not a linked git worktree";
    const INFERRED_DEV = "SCRIPTORIUM_MODE unset, a linked git worktree";
    const ROOT = "/fx/checkout";
    const linked = (file) => file === path.join(ROOT, ".git");
    const plain = () => false;
    let inferredOk = true;
    let explicitOk = true;
    let invalidOk = true;
    const bad = [];
    for (const [arm, gitIsFile] of [["linked", linked], ["plain", plain]]) {
      const facts = { rootDir: ROOT, gitIsFile };
      for (const modeEnv of [undefined, null, ""]) {
        const got = resolveInstanceMode({ modeEnv, ...facts });
        const ok = got.source === "inferred" && got.warning === null &&
          (arm === "linked" ? got.mode === "dev" && got.reason === INFERRED_DEV : got.mode === "primary" && got.reason === INFERRED_PRIMARY);
        if (!ok) bad.push(JSON.stringify({ arm, modeEnv, got }));
        inferredOk &&= ok;
      }
      for (const mode of INSTANCE_MODES) {
        const got = resolveInstanceMode({ modeEnv: mode, ...facts });
        const ok = got.mode === mode && got.source === "env" && got.reason === `SCRIPTORIUM_MODE=${mode}` && got.warning === null;
        if (!ok) bad.push(JSON.stringify({ arm, mode, got }));
        explicitOk &&= ok;
      }
      for (const value of ["Primary", "PROBE", " primary", "primary ", "prod", "1", "dev,probe", INVALID_SENTINEL]) {
        const got = resolveInstanceMode({ modeEnv: value, ...facts });
        const ok = got.mode === "dev" && got.source === "invalid" &&
          got.reason === "SCRIPTORIUM_MODE is not primary, dev or probe" &&
          typeof got.warning === "string" && got.warning.startsWith("[config] SCRIPTORIUM_MODE ") &&
          !got.warning.includes(INVALID_SENTINEL) && !got.reason.includes(INVALID_SENTINEL);
        if (!ok) bad.push(JSON.stringify({ arm, value, got }));
        invalidOk &&= ok;
      }
    }
    // A missing or non-function fact reads as a plain clone (primary), and only
    // the checkout's own .git counts.
    const facts0 = [
      resolveInstanceMode({}), resolveInstanceMode({ rootDir: ROOT }), resolveInstanceMode({ rootDir: ROOT, gitIsFile: true }),
      resolveInstanceMode({ rootDir: "/fx/other", gitIsFile: linked }),
    ];
    const factsOk = facts0.every((got) => got.mode === "primary" && got.reason === INFERRED_PRIMARY) &&
      resolveInstanceMode({ rootDir: ROOT, gitIsFile: () => "yes" }).mode === "primary";
    check("resolveInstanceMode: MODE unset or \"\" follows the checkout: a linked git worktree is dev, anything else primary (no port or state-dir arm)",
      inferredOk && factsOk, bad.join(" | ").slice(0, 600) || JSON.stringify(facts0));
    check("resolveInstanceMode: an explicit primary/dev/probe wins in a worktree and a clone (source env, no warning)",
      explicitOk, bad.join(" | ").slice(0, 600));
    check("resolveInstanceMode: any other value is dev/invalid, even in a plain clone, with a warning that never echoes it",
      invalidOk, bad.join(" | ").slice(0, 600));
    // MODE is shell-env only: `primary` from an env file (the shared,
    // symlinked .env.local) fails closed in a worktree and a clone; a file's
    // dev or probe is honored (neither reaches live state).
    {
      const fileBad = [];
      for (const gitIsFile of [linked, plain]) {
        const facts = { rootDir: ROOT, gitIsFile, fromEnvFile: true };
        const got = resolveInstanceMode({ modeEnv: "primary", ...facts });
        if (!(got.mode === "dev" && got.source === "invalid" &&
          got.reason === "SCRIPTORIUM_MODE=primary is set in an env file" &&
          typeof got.warning === "string" && got.warning.startsWith("[config] SCRIPTORIUM_MODE=primary is set in an env file: ") &&
          got.warning.includes("the service env"))) fileBad.push(JSON.stringify({ got }));
        for (const mode of ["dev", "probe"]) {
          const honored = resolveInstanceMode({ modeEnv: mode, ...facts });
          if (!(honored.mode === mode && honored.source === "env" && honored.warning === null)) {
            fileBad.push(JSON.stringify({ mode, honored }));
          }
        }
        const shell = resolveInstanceMode({ modeEnv: "primary", rootDir: ROOT, gitIsFile, fromEnvFile: "1" });
        if (shell.mode !== "primary") fileBad.push(JSON.stringify({ truthyNonBoolean: shell }));
      }
      check("resolveInstanceMode: an env file's primary is dev/invalid everywhere; its dev/probe stand; only fromEnvFile === true counts",
        fileBad.length === 0, fileBad.join(" | ").slice(0, 600));
    }
    check("INSTANCE_MODES is exactly primary, dev, probe (frozen)",
      JSON.stringify(INSTANCE_MODES) === JSON.stringify(["primary", "dev", "probe"]) && Object.isFrozen(INSTANCE_MODES));

    // The leak sweep's default: explicit or inferred -> primary only; invalid
    // -> the legacy arm (the default state dir).
    let sweepOk = true;
    for (const isDefaultStateDir of [true, false]) {
      for (const source of ["env", "inferred"]) {
        for (const mode of INSTANCE_MODES) {
          sweepOk &&= leakSweepDefault({ mode, source, isDefaultStateDir }) === (mode === "primary");
        }
      }
      sweepOk &&= leakSweepDefault({ mode: "dev", source: "invalid", isDefaultStateDir }) === isDefaultStateDir;
    }
    check("leakSweepDefault: an explicit or inferred mode is on iff primary (dir ignored: a bare worktree boot is off); invalid is the default-state-dir arm", sweepOk);
    check(
      "leakSweepEnabled over leakSweepDefault: =1 forces a probe on, =0 forces the primary off, unset follows the mode",
      leakSweepEnabled("1", leakSweepDefault({ mode: "probe", source: "env", isDefaultStateDir: true })) === true &&
        leakSweepEnabled("0", leakSweepDefault({ mode: "primary", source: "env", isDefaultStateDir: true })) === false &&
        leakSweepEnabled("", leakSweepDefault({ mode: "dev", source: "inferred", isDefaultStateDir: true })) === false &&
        leakSweepEnabled("", leakSweepDefault({ mode: "primary", source: "env", isDefaultStateDir: false })) === true,
    );
    check("leakSweepEnabled: a truthy non-boolean default is not on", leakSweepEnabled("", 1) === false && leakSweepEnabled("", "1") === false);

    check("instanceModeLogLine: `[boot] instance mode=<m> source=<s> port=<p>`",
      instanceModeLogLine({ mode: "dev", source: "inferred", port: 4100 }) === "[boot] instance mode=dev source=inferred port=4100" &&
        instanceModeLogLine({ mode: "primary", source: "env", port: 3777 }) === "[boot] instance mode=primary source=env port=3777");
    // The upstream guard's sentences (its truth table: probe-config-schema).
    {
      const devWarning = upstreamRefusedWarning("Slack", ["Web API", "Socket Mode"], { mode: "dev", reason: INFERRED_DEV });
      const probeWarning = upstreamRefusedWarning("Slack", ["events relay"], { mode: "probe", reason: "SCRIPTORIUM_MODE=probe" });
      check(
        "upstreamRefusedWarning: names the integration, what, the mode, its reason and the fix (SCRIPTORIUM_MODE=primary, or DEV_ALLOW_UPSTREAM on dev)",
        devWarning.startsWith(`Slack Web API and Socket Mode disabled for isolated state (this instance is dev: ${INFERRED_DEV}). `) &&
          devWarning.includes("set SCRIPTORIUM_MODE=primary in its service env") &&
          devWarning.includes("set SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 in the shell"),
        devWarning,
      );
      check(
        "upstreamRefusedWarning: a probe's names no opt-in (a probe only reaches loopback fakes)",
        probeWarning === "Slack events relay disabled for isolated state (this instance is probe: SCRIPTORIUM_MODE=probe). " +
          "A probe instance only reaches loopback fakes." && !probeWarning.includes("DEV_ALLOW_UPSTREAM"),
        probeWarning,
      );
      // Connect's 403s carry the same mode, reason and fix.
      const devRefusal = upstreamRefusal("Linear Connect", { mode: "dev", reason: INFERRED_DEV });
      const probeRefusal = upstreamRefusal("Slack Connect", { mode: "probe", reason: "SCRIPTORIUM_MODE=probe" });
      check(
        "upstreamRefusal: names what, the mode, its reason and the fix (\"disabled for isolated state\", the flag); a probe's names no opt-in",
        devRefusal.startsWith(`Linear Connect is disabled for isolated state (this instance is dev: ${INFERRED_DEV}). ` +
          "If this is your main server, set SCRIPTORIUM_MODE=primary in its service env") &&
          devRefusal.includes("SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1") &&
          probeRefusal === "Slack Connect is disabled for isolated state (this instance is probe: SCRIPTORIUM_MODE=probe). " +
            "A probe instance only reaches loopback fakes.",
        JSON.stringify({ devRefusal, probeRefusal }),
      );
    }

    // The snapshot: one key per instance knob, frozen; dropInstanceEnvKeys
    // deletes both spellings of each and nothing else.
    check("INSTANCE_ENV is frozen and snapshots exactly MODE, SERVICE_LABEL and DEFAULT_PROJECT_DIR (1.6)",
      Object.isFrozen(INSTANCE_ENV) &&
        JSON.stringify(Object.keys(INSTANCE_ENV)) === JSON.stringify(["MODE", "SERVICE_LABEL", "DEFAULT_PROJECT_DIR"]),
      JSON.stringify(Object.keys(INSTANCE_ENV)));
    {
      const env = { REPORT_VIEWER_MODE: "dev", SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_TASKS: "1", MODE: "x", REPORT_VIEWER_MODES: "y" };
      dropInstanceEnvKeys(env);
      const env2 = { REPORT_VIEWER_SERVICE_LABEL: "a", SCRIPTORIUM_SERVICE_LABEL: "a", REPORT_VIEWER_MODE: "dev" };
      dropInstanceEnvKeys(env2, ["SERVICE_LABEL"]);
      check(
        "dropInstanceEnvKeys: both spellings of each instance key go, nothing else (an unprefixed MODE, a longer name, another knob stay)",
        JSON.stringify(Object.keys(env).sort()) === JSON.stringify(["MODE", "REPORT_VIEWER_MODES", "REPORT_VIEWER_TASKS"]) &&
          JSON.stringify(Object.keys(env2)) === JSON.stringify(["REPORT_VIEWER_MODE"]),
        JSON.stringify({ env, env2 }),
      );
    }

    // Real imports in a child process (an env built from scratch, an empty env
    // file): the constants each arm computes, the warning on stderr, and that
    // no spelling of MODE survives in process.env or reaches a grandchild that
    // inherits process.env implicitly (execFileSync with no env option).
    // This checkout may be a linked worktree (probes run in them) or a clone:
    // the "clone" arm pins SCRIPTORIUM_TEST_ASSUME_CLONE=1, the bare arm reads
    // the fact off this checkout's .git.
    const configUrl = pathToFileURL(modulePath("config")).href;
    const MODE_KEY_RE = "/^(?:REPORT_VIEWER|SCRIPTORIUM)_MODE$/";
    const NAMES = [
      "INSTANCE_ENV", "INSTANCE_MODE", "INSTANCE_MODE_SOURCE", "INSTANCE_MODE_REASON", "IS_PRIMARY_INSTANCE",
      "DEV_ALLOW_UPSTREAM", "LEAK_SWEEP_DEFAULT",
    ];
    const grandchild = `process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => ${MODE_KEY_RE}.test(k))))`;
    // On stdin, never a long argv element.
    const script =
      `import { execFileSync } from "node:child_process";\n` +
      ENV_FILL_BEFORE +
      `const c = await import(${JSON.stringify(configUrl)});\n` +
      `const grandchild = JSON.parse(execFileSync(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { encoding: "utf8" }));\n` +
      `process.stdout.write(JSON.stringify({ ...Object.fromEntries(${JSON.stringify(NAMES)}.map((n) => [n, c[n]])), ` +
      `frozen: Object.isFrozen(c.INSTANCE_ENV), left: Object.keys(process.env).filter((k) => ${MODE_KEY_RE}.test(k)), ` +
      `grandchild, filled: ${ENV_FILL_EXPR}, line: c.instanceModeLogLine() }));\n`;
    const importInstance = (env) => {
      const run = spawnSync(process.execPath, ["--input-type=module"], {
        input: script,
        encoding: "utf8",
        env: { HOME: tmp, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env },
      });
      let printed = null;
      try {
        printed = JSON.parse(run.stdout);
      } catch {
        /* reported below */
      }
      return { status: run.status, stderr: run.stderr || "", printed };
    };
    const inWorktree = fsSync.statSync(path.join(ROOT_DIR, ".git"), { throwIfNoEntry: false })?.isFile() === true;
    const clone = { PORT: "3777", SCRIPTORIUM_TEST_ASSUME_CLONE: "1" };
    const custom = { PORT: "4100", REPORT_VIEWER_STATE_DIR: path.join(tmp, "instance-state"), SCRIPTORIUM_TEST_ASSUME_CLONE: "1" };
    const want = (mode, source, reason, extra = {}) => ({
      INSTANCE_MODE: mode, INSTANCE_MODE_SOURCE: source, INSTANCE_MODE_REASON: reason,
      IS_PRIMARY_INSTANCE: mode === "primary", DEV_ALLOW_UPSTREAM: false, LEAK_SWEEP_DEFAULT: mode === "primary",
      ...extra,
    });
    const instanceFile = path.join(tmp, "instance-mode.env");
    fsSync.writeFileSync(instanceFile, "SCRIPTORIUM_MODE=dev\n");
    const primaryFile = path.join(tmp, "instance-mode-primary.env");
    fsSync.writeFileSync(primaryFile, "SCRIPTORIUM_MODE=primary\n");
    for (const [label, env, expected, snapshot] of [
      ["MODE unset in a plain clone (the owner's launchd server) is primary/inferred, every live guard on",
        { ...clone }, want("primary", "inferred", INFERRED_PRIMARY), undefined],
      [`MODE unset in this checkout (${inWorktree ? "a linked worktree: dev, its sweep off" : "a clone: primary"}) on a custom port`,
        { PORT: "4100" },
        inWorktree ? want("dev", "inferred", INFERRED_DEV) : want("primary", "inferred", INFERRED_PRIMARY), undefined],
      ["SCRIPTORIUM_MODE=dev in a clone is dev/env: not primary, no sweep",
        { ...clone, SCRIPTORIUM_MODE: "dev" }, want("dev", "env", "SCRIPTORIUM_MODE=dev"), "dev"],
      ["the legacy REPORT_VIEWER_MODE=primary on a custom dir and port is primary/env",
        { ...custom, REPORT_VIEWER_MODE: "primary" }, want("primary", "env", "SCRIPTORIUM_MODE=primary"), "primary"],
      ["both spellings, equal (probe), on a custom dir: probe/env",
        { ...custom, SCRIPTORIUM_MODE: "probe", REPORT_VIEWER_MODE: "probe" }, want("probe", "env", "SCRIPTORIUM_MODE=probe"), "probe"],
      ["a dev instance with DEV_ALLOW_UPSTREAM=1 reads the opt-in (dev.sh's DEV_SLACK_SOCKET), and is still not primary",
        { ...custom, SCRIPTORIUM_MODE: "dev", SCRIPTORIUM_DEV_ALLOW_UPSTREAM: "1" },
        want("dev", "env", "SCRIPTORIUM_MODE=dev", { DEV_ALLOW_UPSTREAM: true }), "dev"],
      ["an invalid MODE in a clone is dev/invalid (fail closed), the sweep keeps the default-dir arm",
        { ...clone, SCRIPTORIUM_MODE: INVALID_SENTINEL },
        want("dev", "invalid", "SCRIPTORIUM_MODE is not primary, dev or probe", { LEAK_SWEEP_DEFAULT: true }), INVALID_SENTINEL],
      // MODE is shell-env only (phase 2 increment 2.3b): the loader never reads it
      // from an env file (a file-forbidden diagnostic), so a line there changes
      // nothing and fills nothing.
      ["an env-file MODE=dev line is never read: a clone stays primary/inferred",
        { ...clone, REPORT_VIEWER_ENV_FILES: instanceFile }, want("primary", "inferred", INFERRED_PRIMARY,
          { filled: [] }), undefined],
      ["an env-file DEV_ALLOW_UPSTREAM line is never read (shell env only)",
        { ...custom, SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_ENV_FILES: path.join(tmp, "instance-upstream.env") },
        want("dev", "env", "SCRIPTORIUM_MODE=dev", { filled: [] }), "dev"],
      ["an env-file primary line in a clone changes nothing (primary/inferred, as with no line)",
        { ...clone, REPORT_VIEWER_ENV_FILES: primaryFile }, want("primary", "inferred", INFERRED_PRIMARY,
          { filled: [] }), undefined],
      ["a shell MODE=primary beats an env file's line and stays primary (the file fills nothing)",
        { ...custom, SCRIPTORIUM_MODE: "primary", REPORT_VIEWER_ENV_FILES: primaryFile },
        want("primary", "env", "SCRIPTORIUM_MODE=primary", { filled: [] }), "primary"],
    ]) {
      if (env.REPORT_VIEWER_ENV_FILES === path.join(tmp, "instance-upstream.env")) {
        fsSync.writeFileSync(env.REPORT_VIEWER_ENV_FILES, "SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1\n");
      }
      const { status, stderr, printed } = importInstance(env);
      const p = printed || {};
      const valuesOk = Object.entries(expected).every(([name, value]) => JSON.stringify(p[name]) === JSON.stringify(value));
      const snapshotOk = p.frozen === true && p.INSTANCE_ENV?.MODE === snapshot;
      const goneOk = Array.isArray(p.left) && p.left.length === 0 && Array.isArray(p.grandchild) && p.grandchild.length === 0;
      const lineOk = p.line === `[boot] instance mode=${expected.INSTANCE_MODE} source=${expected.INSTANCE_MODE_SOURCE} port=${env.PORT}`;
      const warnings = stderr.split("\n").filter((line) => line.startsWith("[config] SCRIPTORIUM_MODE"));
      const warnOk = expected.INSTANCE_MODE_SOURCE === "invalid"
        ? warnings.length === 1 && !stderr.includes(INVALID_SENTINEL)
        : warnings.length === 0;
      check(
        `real import: ${label}; INSTANCE_ENV frozen, both MODE spellings gone from process.env and a grandchild`,
        status === 0 && valuesOk && snapshotOk && goneOk && lineOk && warnOk,
        JSON.stringify({ status, printed, stderr: stderr.split("\n").filter(Boolean).slice(0, 3) }).slice(0, 700),
      );
    }
    // MODE is an isolation key: two differing spellings refuse the import.
    {
      const { status, stderr } = importInstance({ ...clone, SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_MODE: "primary" });
      check(
        "real import: differing MODE spellings fail the import, naming both keys",
        status !== 0 && stderr.includes("SCRIPTORIUM_MODE vs REPORT_VIEWER_MODE"),
        stderr.split("\n").find((line) => line.includes("conflicting")) || `status ${status}`,
      );
    }

    // The service label (phase 1 increment 1.5): parseServiceLabel's table, then
    // real imports (the program on stdin, never a long argv element): the shell
    // beats an env file in either spelling, a file's line is read, an invalid
    // value is the default with one warning, and no spelling stays in
    // process.env, reaches a grandchild or is filled from an env file (a file's
    // other line still is).
    {
      const warned = [];
      const parse = (raw) => parseServiceLabel(raw, (line) => warned.push(line));
      const valid = ["local.scriptorium-probe.a", "Fx9", "a.b-c.d", "9lives"].every((label) => parse(label) === label) &&
        parse("  local.scriptorium-probe.pad  ") === "local.scriptorium-probe.pad";
      const empty = [undefined, null, "", "   "].every((raw) => parse(raw) === DEFAULT_SERVICE_LABEL);
      const quietSoFar = warned.length === 0;
      const invalid = ["-lead", ".lead", "has space", "a/b", "a_b", "é.label"].every((raw) => parse(raw) === DEFAULT_SERVICE_LABEL);
      check(
        "parseServiceLabel: a launchd label stands (trimmed), unset/blank is local.scriptorium quietly, anything else warns once and is the default",
        DEFAULT_SERVICE_LABEL === "local.scriptorium" && valid && empty && quietSoFar && invalid && warned.length === 6 &&
          warned.every((line) => line.startsWith("[config] SCRIPTORIUM_SERVICE_LABEL ") && line.endsWith("using local.scriptorium")),
        JSON.stringify({ valid, empty, quietSoFar, invalid, warned: warned.slice(0, 2) }),
      );
    }
    {
      const LABEL_KEY_RE = "/^(?:REPORT_VIEWER|SCRIPTORIUM)_SERVICE_LABEL$/";
      const labelGrandchild = `process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => ${LABEL_KEY_RE}.test(k))))`;
      const labelScript =
        `import { execFileSync } from "node:child_process";\n` +
        ENV_FILL_BEFORE +
        `const c = await import(${JSON.stringify(configUrl)});\n` +
        `const grandchild = JSON.parse(execFileSync(process.execPath, ["-e", ${JSON.stringify(labelGrandchild)}], { encoding: "utf8" }));\n` +
        `process.stdout.write(JSON.stringify({ label: c.SERVICE_LABEL, snapshot: c.INSTANCE_ENV.SERVICE_LABEL ?? null, ` +
        `filled: ${ENV_FILL_EXPR}, left: Object.keys(process.env).filter((k) => ${LABEL_KEY_RE}.test(k)), grandchild }));\n`;
      const importLabel = (env) => {
        const run = spawnSync(process.execPath, ["--input-type=module"], {
          input: labelScript,
          encoding: "utf8",
          env: { HOME: tmp, PATH: process.env.PATH || "", PORT: "4100", REPORT_VIEWER_STATE_DIR: path.join(tmp, "label-state"),
            REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env },
        });
        let printed = null;
        try {
          printed = JSON.parse(run.stdout);
        } catch {
          /* reported below */
        }
        return { status: run.status, stderr: run.stderr || "", printed };
      };
      const labelFile = path.join(tmp, "service-label.env");
      fsSync.writeFileSync(labelFile, "SCRIPTORIUM_SERVICE_LABEL=local.scriptorium-probe.file\nREPORT_VIEWER_TASKS=1\n");
      const legacyLabelFile = path.join(tmp, "service-label-legacy.env");
      fsSync.writeFileSync(legacyLabelFile, "REPORT_VIEWER_SERVICE_LABEL=local.scriptorium-probe.legacy-file\n");
      const badLabelFile = path.join(tmp, "service-label-bad.env");
      fsSync.writeFileSync(badLabelFile, "SCRIPTORIUM_SERVICE_LABEL=not a label\n");
      const DEFAULT = "local.scriptorium";
      for (const [label, env, want, snapshot, warns] of [
        ["no spelling anywhere: local.scriptorium", {}, DEFAULT, null, 0],
        ["a shell SCRIPTORIUM_SERVICE_LABEL beats an env file's line",
          { SCRIPTORIUM_SERVICE_LABEL: "local.scriptorium-probe.shell", REPORT_VIEWER_ENV_FILES: labelFile },
          "local.scriptorium-probe.shell", "local.scriptorium-probe.shell", 0],
        ["a shell REPORT_VIEWER_SERVICE_LABEL (the legacy spelling) beats an env file's canonical line",
          { REPORT_VIEWER_SERVICE_LABEL: "local.scriptorium-probe.shell-legacy", REPORT_VIEWER_ENV_FILES: labelFile },
          "local.scriptorium-probe.shell-legacy", "local.scriptorium-probe.shell-legacy", 0],
        ["an env file's SCRIPTORIUM_SERVICE_LABEL line is read (its TASKS line fills nothing, 2.12)",
          { REPORT_VIEWER_ENV_FILES: labelFile }, "local.scriptorium-probe.file", "local.scriptorium-probe.file", 0],
        ["an env file's REPORT_VIEWER_SERVICE_LABEL line is read",
          { REPORT_VIEWER_ENV_FILES: legacyLabelFile }, "local.scriptorium-probe.legacy-file", "local.scriptorium-probe.legacy-file", 0],
        ["an invalid shell value is local.scriptorium with one warning",
          { SCRIPTORIUM_SERVICE_LABEL: "a/b c" }, DEFAULT, "a/b c", 1],
        ["an invalid env-file value is local.scriptorium with one warning",
          { REPORT_VIEWER_ENV_FILES: badLabelFile }, DEFAULT, "not a label", 1],
      ]) {
        const { status, stderr, printed } = importLabel(env);
        const p = printed || {};
        const warnings = stderr.split("\n").filter((line) => line.startsWith("[config] SCRIPTORIUM_SERVICE_LABEL "));
        const goneOk = Array.isArray(p.left) && p.left.length === 0 && Array.isArray(p.grandchild) && p.grandchild.length === 0;
        // No env-file line reaches process.env (2.12), labelFile's TASKS line
        // included, and never a label spelling.
        const filledOk = Array.isArray(p.filled) && p.filled.length === 0;
        check(
          `real import, service label: ${label}; no spelling in process.env, a grandchild or the env-file fill`,
          status === 0 && p.label === want && p.snapshot === snapshot && goneOk && filledOk && warnings.length === warns,
          JSON.stringify({ status, printed, warnings, stderr: stderr.split("\n").filter(Boolean).slice(0, 3) }).slice(0, 700),
        );
      }
    }
  }

  // --- (m) the default project dir (phase 1 increment 1.6) ---------------------
  // SCRIPTORIUM_DEFAULT_PROJECT_DIR: where pickers and new terminals start, the
  // repo ticket worktrees come from, and a file root. Unset, it is the home dir
  // (no built-in checkout next to this one). An instance key: read once into
  // INSTANCE_ENV from the loader's first pass (the process env, else an env
  // file), then both spellings leave process.env and no env file fills one back,
  // so no shell or agent inherits it. The default FILE_ROOTS hold it only when
  // it is set and exists. Real imports in a child process, as (l).
  {
    const configUrl = pathToFileURL(modulePath("config")).href;
    const KEY_RE = "/^(?:REPORT_VIEWER|SCRIPTORIUM)_DEFAULT_PROJECT_DIR$/";
    const home = path.join(tmp, "project-home");
    const workspaces = path.join(tmp, "project-workspaces");
    const project = path.join(tmp, "project-present");
    const other = path.join(tmp, "project-other");
    const missing = path.join(tmp, "project-missing");
    for (const dir of [home, project, other]) fsSync.mkdirSync(dir, { recursive: true });
    const grandchild = `process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => ${KEY_RE}.test(k))))`;
    // On stdin, never a long argv element.
    const script =
      `import { execFileSync } from "node:child_process";\n` +
      ENV_FILL_BEFORE +
      `const c = await import(${JSON.stringify(configUrl)});\n` +
      `const grandchild = JSON.parse(execFileSync(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { encoding: "utf8" }));\n` +
      `process.stdout.write(JSON.stringify({ dir: c.DEFAULT_PROJECT_DIR, set: c.DEFAULT_PROJECT_DIR_SET, ` +
      `snapshot: c.INSTANCE_ENV.DEFAULT_PROJECT_DIR ?? null, fileRoots: c.FILE_ROOTS, filled: ${ENV_FILL_EXPR}, ` +
      `left: Object.keys(process.env).filter((k) => ${KEY_RE}.test(k)), grandchild }));\n`;
    const importProject = (env) => {
      const run = spawnSync(process.execPath, ["--input-type=module"], {
        input: script,
        encoding: "utf8",
        env: {
          HOME: home, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile,
          REPORT_VIEWER_STATE_DIR: path.join(tmp, "project-state"), REPORT_VIEWER_WORKSPACES_DIR: workspaces, ...env,
        },
      });
      let printed = null;
      try {
        printed = JSON.parse(run.stdout);
      } catch {
        /* reported below */
      }
      return { status: run.status, stderr: run.stderr || "", printed };
    };
    const projectFile = (name, line) => {
      const file = path.join(tmp, name);
      fsSync.writeFileSync(file, `${line}\n`);
      return file;
    };
    const canonicalLine = projectFile("project-canonical.env", `SCRIPTORIUM_DEFAULT_PROJECT_DIR=${project}`);
    const legacyLine = projectFile("project-legacy.env", `REPORT_VIEWER_DEFAULT_PROJECT_DIR=${project}`);
    const unresolved = `${other}/../project-present/`;
    const bare = [home, workspaces];
    const withProject = [home, project, workspaces];
    for (const [label, env, want] of [
      ["unset: the home dir, not set; the default FILE_ROOTS are $HOME and the workspaces root",
        {}, { dir: home, set: false, snapshot: null, fileRoots: bare }],
      ["the SCRIPTORIUM_ spelling in the shell, an existing dir written unresolved: resolved, and a file root between $HOME and the workspaces root",
        { SCRIPTORIUM_DEFAULT_PROJECT_DIR: unresolved }, { dir: project, set: true, snapshot: unresolved, fileRoots: withProject }],
      ["the legacy REPORT_VIEWER_ spelling in the shell, a missing dir: still the default dir, but no file root",
        { REPORT_VIEWER_DEFAULT_PROJECT_DIR: missing }, { dir: missing, set: true, snapshot: missing, fileRoots: bare }],
      ["both spellings in the shell, differing: the canonical one wins (not an isolation key)",
        { SCRIPTORIUM_DEFAULT_PROJECT_DIR: project, REPORT_VIEWER_DEFAULT_PROJECT_DIR: other },
        { dir: project, set: true, snapshot: project, fileRoots: withProject }],
      ["only an env file's canonical line sets it: read from the file, never filled into process.env",
        { REPORT_VIEWER_ENV_FILES: canonicalLine }, { dir: project, set: true, snapshot: project, fileRoots: withProject, filled: [] }],
      ["only an env file's legacy line sets it: read from the file, never filled into process.env",
        { REPORT_VIEWER_ENV_FILES: legacyLine }, { dir: project, set: true, snapshot: project, fileRoots: withProject, filled: [] }],
      ["the shell beats an env file's line (process > file), and the file fills nothing",
        { SCRIPTORIUM_DEFAULT_PROJECT_DIR: other, REPORT_VIEWER_ENV_FILES: canonicalLine },
        { dir: other, set: true, snapshot: other, fileRoots: [home, other, workspaces], filled: [] }],
      ["an empty shell value shadows an env file's line (as on every row): the home dir, not set",
        { SCRIPTORIUM_DEFAULT_PROJECT_DIR: "", REPORT_VIEWER_ENV_FILES: canonicalLine },
        { dir: home, set: false, snapshot: "", fileRoots: bare, filled: [] }],
      ["an explicit FILE_ROOTS list still replaces the default list",
        { SCRIPTORIUM_DEFAULT_PROJECT_DIR: project, SCRIPTORIUM_FILE_ROOTS: other }, { dir: project, set: true, snapshot: project, fileRoots: [other] }],
    ]) {
      const { status, stderr, printed } = importProject(env);
      const p = printed || {};
      const valuesOk = Object.entries(want).every(([name, value]) => JSON.stringify(p[name]) === JSON.stringify(value));
      const goneOk = Array.isArray(p.left) && p.left.length === 0 && Array.isArray(p.grandchild) && p.grandchild.length === 0;
      check(
        `real import: ${label}; both DEFAULT_PROJECT_DIR spellings gone from process.env and a grandchild`,
        status === 0 && valuesOk && goneOk,
        JSON.stringify({ status, printed, stderr: stderr.split("\n").filter(Boolean).slice(0, 3) }).slice(0, 900),
      );
    }
  }

  // --- (n) the terminal locale and the day start (phase 1 increment 1.7) -----
  // TERMINAL_LOCALE (the shells' LANG/LC_CTYPE): SCRIPTORIUM_TERMINAL_LOCALE
  // when set non-blank (as given), else the server's LAUNCHED LC_ALL, then
  // LANG, the first ending in UTF-8 (UTF-8 or utf8, any case), else
  // en_US.UTF-8; an env file's LANG never counts. DAY_START_HOUR: the
  // tasks.dayStartHour row, a whole hour 0-23 (clamped, warned), default 0
  // (the warnings compared; a legacy spelling's info line is not one).
  // resolveTerminalLocale's truth table, then real imports in a child process
  // (an exact env: nothing inherited), as (m).
  {
    const truth = [
      ["unset everything", undefined, {}, "en_US.UTF-8"],
      ["LANG UTF-8", undefined, { LANG: "de_DE.UTF-8" }, "de_DE.UTF-8"],
      ["LC_ALL before LANG", undefined, { LC_ALL: "fr_FR.utf8", LANG: "de_DE.UTF-8" }, "fr_FR.utf8"],
      ["a non-UTF-8 LC_ALL is skipped for LANG", undefined, { LC_ALL: "C", LANG: "de_DE.UTF-8" }, "de_DE.UTF-8"],
      ["a non-UTF-8 LANG is skipped", undefined, { LANG: "en_GB.ISO8859-1" }, "en_US.UTF-8"],
      ["LANG=C", undefined, { LANG: "C" }, "en_US.UTF-8"],
      ["utf8 in any case", undefined, { LANG: "pt_BR.Utf8" }, "pt_BR.Utf8"],
      ["UTF-8 not at the end", undefined, { LANG: "en_US.UTF-8@euro" }, "en_US.UTF-8"],
      ["the row wins over both", "ja_JP.UTF-8", { LC_ALL: "fr_FR.UTF-8", LANG: "de_DE.UTF-8" }, "ja_JP.UTF-8"],
      ["the row as given, trimmed, even a non-UTF-8 one", " C ", { LANG: "de_DE.UTF-8" }, "C"],
      ["a blank row falls through", "  ", { LANG: "de_DE.UTF-8" }, "de_DE.UTF-8"],
    ];
    for (const [label, configured, env, want] of truth) {
      const got = resolveTerminalLocale(configured, env);
      check(`resolveTerminalLocale: ${label} -> ${want}`, got === want, JSON.stringify(got));
    }
    check("DEFAULT_TERMINAL_LOCALE is en_US.UTF-8", DEFAULT_TERMINAL_LOCALE === "en_US.UTF-8");

    const configUrl = pathToFileURL(modulePath("config")).href;
    const ROW_KEYS = JSON.stringify(["terminal.locale", "tasks.dayStartHour"]);
    const script =
      ENV_FILL_BEFORE +
      `const c = await import(${JSON.stringify(configUrl)});\n` +
      `process.stdout.write(JSON.stringify({ locale: c.TERMINAL_LOCALE, day: c.DAY_START_HOUR, filled: ${ENV_FILL_EXPR}, ` +
      `diags: c.CONFIG_DIAGNOSTICS.filter((d) => d.level === "warn" && ${ROW_KEYS}.includes(d.key)).map((d) => d.key + ":" + d.code), ` +
      `kept: { LANG: process.env.LANG ?? null, LC_ALL: process.env.LC_ALL ?? null } }));\n`;
    const importLocale = (env) => {
      const run = spawnSync(process.execPath, ["--input-type=module"], {
        input: script,
        encoding: "utf8",
        env: {
          HOME: path.join(tmp, "locale-home"), PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile,
          REPORT_VIEWER_STATE_DIR: path.join(tmp, "locale-state"), ...env,
        },
      });
      let printed = null;
      try {
        printed = JSON.parse(run.stdout);
      } catch {
        /* reported below */
      }
      return { status: run.status, stderr: run.stderr || "", printed };
    };
    const localeFile = (name, lines) => {
      const file = path.join(tmp, name);
      fsSync.writeFileSync(file, `${lines.join("\n")}\n`);
      return file;
    };
    const rowLine = localeFile("locale-row.env", ["SCRIPTORIUM_TERMINAL_LOCALE=pt_BR.UTF-8", "SCRIPTORIUM_DAY_START_HOUR=7"]);
    const langLine = localeFile("locale-lang.env", ["LANG=de_DE.UTF-8", "LC_ALL=fr_FR.UTF-8"]);
    for (const [label, env, want] of [
      ["nothing set: en_US.UTF-8, day start 0", {}, { locale: "en_US.UTF-8", day: 0, diags: [] }],
      ["a launched UTF-8 LANG", { LANG: "de_DE.UTF-8" }, { locale: "de_DE.UTF-8", kept: { LANG: "de_DE.UTF-8", LC_ALL: null } }],
      ["a launched UTF-8 LC_ALL before LANG", { LC_ALL: "fr_FR.utf8", LANG: "de_DE.UTF-8" }, { locale: "fr_FR.utf8" }],
      ["a launched non-UTF-8 LC_ALL is skipped for LANG", { LC_ALL: "C", LANG: "de_DE.UTF-8" }, { locale: "de_DE.UTF-8" }],
      ["a launched non-UTF-8 LANG is skipped: the default", { LANG: "en_GB.ISO8859-1" }, { locale: "en_US.UTF-8" }],
      ["the canonical row in the shell beats LC_ALL and LANG",
        { SCRIPTORIUM_TERMINAL_LOCALE: "ja_JP.UTF-8", LC_ALL: "fr_FR.UTF-8", LANG: "de_DE.UTF-8" }, { locale: "ja_JP.UTF-8" }],
      ["the legacy REPORT_VIEWER_ spelling of the row", { REPORT_VIEWER_TERMINAL_LOCALE: "ko_KR.UTF-8" }, { locale: "ko_KR.UTF-8" }],
      ["a blank row falls through to the launched LANG", { SCRIPTORIUM_TERMINAL_LOCALE: "  ", LANG: "de_DE.UTF-8" }, { locale: "de_DE.UTF-8" }],
      ["an env file's row lines are read (locale and day start), never filled into process.env",
        { REPORT_VIEWER_ENV_FILES: rowLine, LANG: "de_DE.UTF-8" }, { locale: "pt_BR.UTF-8", day: 7, filled: [] }],
      ["an env file's LANG/LC_ALL never count (launched only): the default",
        { REPORT_VIEWER_ENV_FILES: langLine }, { locale: "en_US.UTF-8", filled: [] }],
      ["the day start in the shell, canonical", { SCRIPTORIUM_DAY_START_HOUR: "4" }, { day: 4, diags: [] }],
      ["the day start, legacy spelling, 23", { REPORT_VIEWER_DAY_START_HOUR: "23" }, { day: 23, diags: [] }],
      ["the shell's day start beats an env file's", { SCRIPTORIUM_DAY_START_HOUR: "5", REPORT_VIEWER_ENV_FILES: rowLine }, { day: 5 }],
      ["a day start past 23 is clamped, warned", { SCRIPTORIUM_DAY_START_HOUR: "30" }, { day: 23, diags: ["tasks.dayStartHour:clamped"] }],
      ["a day start that is no number is the default 0, warned", { SCRIPTORIUM_DAY_START_HOUR: "4am" },
        { day: 0, diags: ["tasks.dayStartHour:invalid"] }],
    ]) {
      const { status, stderr, printed } = importLocale(env);
      const p = printed || {};
      const valuesOk = Object.entries(want).every(([name, value]) => JSON.stringify(p[name]) === JSON.stringify(value));
      check(
        `real import: ${label}`,
        status === 0 && valuesOk && Array.isArray(p.filled) && p.filled.length === 0,
        JSON.stringify({ status, printed, stderr: stderr.split("\n").filter(Boolean).slice(0, 3) }).slice(0, 900),
      );
    }
  }

  // --- (f) mirrorDemandHoldMs truth table: every number <= 0 is the kill
  // switch (a "0.0" or a quoted " 0" in .env.local must not mean 5000).
  for (const [raw, want] of [
    ["0", 0], ["0.0", 0], [" 0", 0], ["00", 0], ["-5", 0],
    ["", 5000], [undefined, 5000], ["abc", 5000],
    ["100", 250], ["30000", 20000], ["1200", 1200], [" 800 ", 800],
    ["0 # off", 0], ["800 # ms", 800], ["# 0", 5000],
  ]) {
    check(`mirrorDemandHoldMs(${JSON.stringify(raw)}) === ${want}`, mirrorDemandHoldMs(raw) === want);
  }

  // --- (i) ptyhostSockDir truth table (Phase 0 increment 0.6) ---------------
  // A socket path may be at most 103 bytes (macOS sun_path is 104 with the NUL).
  // Within budget the sockets stay in the state dir, byte-identical to the old
  // layout (the owner's live daemons); past it they are named through
  // /tmp/ptysock-<uid>-<sha256(stateDir) first 12 hex>/ptyhost. probe-lib's
  // probeSockBudget mirrors the rule (it cannot import config.js) and must agree.
  {
    const uid = 501;
    const sockLen = (dir) => Buffer.byteLength(path.join(dir, `${"x".repeat(13)}.sock`));
    const stateFor = (bytes, base = "/Users/ada/", fill = "s") => {
      const fixed = Buffer.byteLength(path.join(`${base}${fill}`, "ptyhost", `${"x".repeat(13)}.sock`)) - Buffer.byteLength(fill);
      return `${base}${fill.repeat(Math.max(1, Math.floor((bytes - fixed) / Buffer.byteLength(fill))))}`;
    };
    const aliasFor = (stateDir, u = uid) =>
      path.join("/tmp", `ptysock-${u}-${createHash("sha256").update(stateDir).digest("hex").slice(0, 12)}`, "ptyhost");
    const at103 = stateFor(103);
    const at104 = stateFor(104);
    const multibyte = stateFor(104, "/Users/ada/", "é"); // 2 bytes a char: fewer than 103 chars, over 103 bytes
    const deep = `/Users/ada/${"clones/".repeat(14)}scriptorium/.logs`;
    const owner = "/Users/ada/src/report-viewer/.logs";
    check("fixture: the 103-byte row is exactly 103 bytes", sockLen(path.join(at103, "ptyhost")) === 103, String(sockLen(path.join(at103, "ptyhost"))));
    check("fixture: the 104-byte row is exactly 104 bytes", sockLen(path.join(at104, "ptyhost")) === 104, String(sockLen(path.join(at104, "ptyhost"))));
    check(
      "fixture: the multibyte row is over 103 bytes but under 103 characters",
      sockLen(path.join(multibyte, "ptyhost")) > 103 && path.join(multibyte, "ptyhost", `${"x".repeat(13)}.sock`).length <= 103,
    );
    for (const [label, stateDir, want] of [
      ["owner-like short path stays direct", owner, "direct"],
      ["exactly 103 bytes stays direct", at103, "direct"],
      ["104 bytes takes the alias", at104, "alias"],
      ["over 103 BYTES (multibyte) takes the alias", multibyte, "alias"],
      ["a deep clone takes the alias", deep, "alias"],
    ]) {
      const ptyhostDir = path.join(stateDir, "ptyhost");
      const got = ptyhostSockDir(ptyhostDir, { uid, stateDir });
      const expected = want === "direct" ? ptyhostDir : aliasFor(stateDir);
      check(`ptyhostSockDir: ${label}`, got === expected, `${got} (${sockLen(got)} bytes)`);
      check(`ptyhostSockDir: ${label}: its socket path fits 103 bytes`, sockLen(got) <= 103, String(sockLen(got)));
      check(
        `probe-lib probeSockBudget agrees: ${label}`,
        probeSockBudget(stateDir, { uid }).sockDir === got && probeSockBudget(stateDir, { uid }).alias === (want === "alias"),
      );
    }
    check(
      "ptyhostSockDir: a pure function of the state dir (same input, same answer)",
      ptyhostSockDir(path.join(deep, "ptyhost"), { uid, stateDir: deep }) ===
        ptyhostSockDir(path.join(deep, "ptyhost"), { uid, stateDir: deep }),
    );
    check(
      "ptyhostSockDir: another state dir or uid gets another alias",
      ptyhostSockDir(path.join(at104, "ptyhost"), { uid, stateDir: at104 }) !==
        ptyhostSockDir(path.join(multibyte, "ptyhost"), { uid, stateDir: multibyte }) &&
        ptyhostSockDir(path.join(deep, "ptyhost"), { uid: 502, stateDir: deep }) === aliasFor(deep, 502),
    );
    check(
      "ptyhostSockDir: the alias prefix is not rv- (never probe residue to leak-monitor)",
      !path.basename(path.dirname(aliasFor(deep))).startsWith("rv-"),
    );
    check(
      "PTYHOST_SOCK_DIR is ptyhostSockDir(PTYHOST_DIR) for this process",
      PTYHOST_SOCK_DIR === ptyhostSockDir(PTYHOST_DIR, { uid: process.getuid(), stateDir: STATE_DIR }),
      PTYHOST_SOCK_DIR,
    );
  }

  // --- (e) the default-off flags (phase 0 increment 0.8) ---------------------
  // Every integration and host side effect is =1 opt-in on EVERY instance, the
  // live one included: {} is off on both arms. The live check is a one-way OFF
  // wall: =1 is on on the live arm, and on an isolated one only with its probe
  // seam (a fixture, a fake binary, a loopback URL), so no .env.local line can
  // turn a worktree or probe boot on. Any value but "1" is off, and a truthy
  // non-boolean liveInstance is not live. Messages name keys, never values.
  const NOT_ONE = ["0", "", "true", "yes", " 1", "display"];
  // No isolated requirement: =1 is on wherever the feature runs.
  const plainFlag = (label, fn, flagKey) => {
    check(`${label}: {} is off on both arms`, fn({}, true) === false && fn({}, false) === false);
    check(`${label}: =1 is on on both arms`, fn({ [flagKey]: "1" }, true) === true && fn({ [flagKey]: "1" }, false) === true);
    check(`${label}: any value but "1" is off`, NOT_ONE.every((v) => fn({ [flagKey]: v }, true) === false));
  };

  // WhatsApp's two-fixture rule and WeChat's badge fixture are their plugins'
  // manifests since 3.6 and 3.7 (the "whatsapp plugin" and "wechat plugin"
  // blocks below); Reviews' rule is the pr-reviews plugin's since 3.15 (the
  // "pr-reviews plugin" block below).
  // The Codex defaults (phase 0 increment 0.7c): unset or blank, nothing is
  // forced; the effort and model are trimmed text, the legacy overrides =1 only.
  check(
    "codexDefaults: unset or blank forces nothing; set values pass through trimmed; legacy is =1 only",
    JSON.stringify(codexDefaults({})) === JSON.stringify({ effort: null, legacyOverrides: false, model: null }) &&
      JSON.stringify(codexDefaults({ REPORT_VIEWER_CODEX_EFFORT: " ", REPORT_VIEWER_CODEX_LEGACY_OVERRIDES: "", REPORT_VIEWER_CODEX_MODEL: "" }))
        === JSON.stringify({ effort: null, legacyOverrides: false, model: null }) &&
      JSON.stringify(codexDefaults({ REPORT_VIEWER_CODEX_EFFORT: " ultra ", REPORT_VIEWER_CODEX_LEGACY_OVERRIDES: "1", REPORT_VIEWER_CODEX_MODEL: "gpt-6-luna" }))
        === JSON.stringify({ effort: "ultra", legacyOverrides: true, model: "gpt-6-luna" }) &&
      codexDefaults({ REPORT_VIEWER_CODEX_LEGACY_OVERRIDES: "true" }).legacyOverrides === false,
  );
  // The leak sweep itself stays on for the default state dir (leakSweepEnabled,
  // (d)); only its SIGKILL tier is the opt-in.
  plainFlag("leakKillEnabled", leakKillEnabled, "REPORT_VIEWER_LEAK_KILL");
  // Ticket worktrees' =1 is the ticket-worktrees plugin's manifest since 3.12
  // (the "ticket-worktrees plugin" block below).
  // Where new workspace dirs go (phase 0 increment 0.12): a state dir outside
  // the checkout holds them, one inside it (the default .logs) falls back to
  // ~/scriptorium-workspaces, and the result is never inside the checkout.
  {
    const app = "/fx/app";
    const home = "/fx/home";
    const cases = {
      inside: defaultWorkspacesRoot({ stateDir: `${app}/.logs`, rootDir: app, home }),
      checkout: defaultWorkspacesRoot({ stateDir: app, rootDir: app, home }),
      dotted: defaultWorkspacesRoot({ stateDir: `${app}/..dotted`, rootDir: app, home }),
      outside: defaultWorkspacesRoot({ stateDir: "/fx/tmp/rv-state", rootDir: app, home }),
      parent: defaultWorkspacesRoot({ stateDir: "/fx", rootDir: app, home }),
    };
    check(
      "defaultWorkspacesRoot: a state dir inside the checkout gives ~/scriptorium-workspaces; one outside gives <stateDir>/workspaces",
      cases.inside === "/fx/home/scriptorium-workspaces" && cases.checkout === "/fx/home/scriptorium-workspaces" &&
        cases.dotted === "/fx/home/scriptorium-workspaces" && cases.outside === "/fx/tmp/rv-state/workspaces" &&
        cases.parent === "/fx/workspaces",
      JSON.stringify(cases),
    );
    check(
      "defaultWorkspacesRoot: the default is never inside the checkout",
      Object.values(cases).every((root) => {
        const rel = path.relative(app, root);
        return rel === ".." || rel.startsWith(`..${path.sep}`);
      }),
      JSON.stringify(cases),
    );
    // The inside test runs on canonical forms (a state dir reached through a
    // symlink into the checkout is still inside), the answer keeps the lexical
    // state dir.
    const viaLink = (p) => p.replace(/^\/fx\/link(?=\/|$)/, app);
    const linked = {
      inside: defaultWorkspacesRoot({ stateDir: "/fx/link/.logs", rootDir: app, home, canonical: viaLink }),
      outside: defaultWorkspacesRoot({ stateDir: "/fx/other/state", rootDir: "/fx/link", home, canonical: viaLink }),
    };
    check(
      "defaultWorkspacesRoot: compares canonical forms, returns the lexical state dir's root",
      linked.inside === "/fx/home/scriptorium-workspaces" && linked.outside === "/fx/other/state/workspaces",
      JSON.stringify(linked),
    );
  }
  // realpathNearestSync: a missing tail is re-joined onto the nearest existing
  // ancestor's realpath (os.tmpdir() is /var/... -> /private/var/... on macOS),
  // a symlinked ancestor resolves, and nothing is created.
  {
    const realTmp = fsSync.realpathSync(tmp);
    const missing = path.join(tmp, "nearest", "a", "b");
    fsSync.mkdirSync(path.join(tmp, "nearest-target"));
    fsSync.symlinkSync(path.join(tmp, "nearest-target"), path.join(tmp, "nearest-link"));
    const got = {
      missing: realpathNearestSync(missing),
      linked: realpathNearestSync(path.join(tmp, "nearest-link", "fresh")),
      relative: realpathNearestSync("."),
    };
    check(
      "realpathNearestSync: missing tail re-joined on the real ancestor, symlinks followed, nothing created",
      got.missing === path.join(realTmp, "nearest", "a", "b") &&
        got.linked === path.join(realTmp, "nearest-target", "fresh") &&
        got.relative === fsSync.realpathSync(".") &&
        !fsSync.existsSync(path.join(tmp, "nearest")) && !fsSync.existsSync(path.join(tmp, "nearest-target", "fresh")),
      JSON.stringify({ realTmp, ...got }),
    );
  }
  check(
    "reportsConfig: only a non-empty REPORTS_DIR names a root; the watcher needs it, and =0 still turns it off",
    JSON.stringify([
      reportsConfig({}), reportsConfig({ REPORTS_DIR: "" }), reportsConfig({ REPORT_VIEWER_REPORTS_WATCH: "1" }),
      reportsConfig({ REPORTS_DIR: "/fx/reports" }), reportsConfig({ REPORTS_DIR: "/fx/reports", REPORT_VIEWER_REPORTS_WATCH: "0" }),
    ]) === JSON.stringify([
      { root: null, watch: false }, { root: null, watch: false }, { root: null, watch: false },
      { root: "/fx/reports", watch: true }, { root: "/fx/reports", watch: false },
    ]),
  );
  // The resume fallback (phase 0 increment 0.11): only an exact "1" resumes an
  // unrecorded permission mode in bypass mode; anything else is ask mode.
  plainFlag("agentResumeAssumeYolo", agentResumeAssumeYolo, "REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO");
  check(
    "agentResumeAssumeYolo: \"1\" is on; \"\", \"0\", \"true\" and unset are off",
    agentResumeAssumeYolo({ REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO: "1" }) === true &&
      ["", "0", "true"].every((v) => agentResumeAssumeYolo({ REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO: v }) === false) &&
      agentResumeAssumeYolo({}) === false,
  );
  {
    const launched = { SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: "1" };
    check("agentResumeAssumeYolo: the canonical SCRIPTORIUM_ spelling is not read directly (the rule reads ENV's internal key)",
      agentResumeAssumeYolo(launched) === false);
    check("agentResumeAssumeYolo: the canonical SCRIPTORIUM_ spelling is on through the loader (config.js's ENV)",
      agentResumeAssumeYolo(resolvedEnv(launched)) === true);
  }
  // Reviews' Codex permission (phase 0 increment 0.10): only an exact "1"
  // launches review Codex with bypass; anything else runs it sandboxed.
  plainFlag("reviewsCodexBypass", reviewsCodexBypass, "REPORT_VIEWER_REVIEWS_CODEX_BYPASS");
  check(
    "reviewsCodexBypass: \"1\" is on; \"\", \"0\", \"true\" and unset are off",
    reviewsCodexBypass({ REPORT_VIEWER_REVIEWS_CODEX_BYPASS: "1" }) === true &&
      ["", "0", "true"].every((v) => reviewsCodexBypass({ REPORT_VIEWER_REVIEWS_CODEX_BYPASS: v }) === false) &&
      reviewsCodexBypass({}) === false,
  );
  {
    const launched = { SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "1" };
    check("reviewsCodexBypass: the canonical SCRIPTORIUM_ spelling is not read directly (the rule reads ENV's internal key)",
      reviewsCodexBypass(launched) === false);
    check("reviewsCodexBypass: the canonical SCRIPTORIUM_ spelling is on through the loader (config.js's ENV)",
      reviewsCodexBypass(resolvedEnv(launched)) === true);
  }
  // The Requests console (phase 0 increment 0.9; a plugin since phase 3
  // increment 3.17): its manifest's enable rule over the loader's layers, the
  // same resolvePluginStates the server runs. The shell, settings.json or
  // (2.11) an env-file line on the primary only; its seam and reap knobs never.
  {
    const manifests = await loadPlugins();
    const requestsState = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: { claude: { path: "/fx/bin/claude" } } };
      const rows = pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode });
      return rows.find((row) => row.id === "requests")?.state;
    };
    check("requests plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "requests"));
    check(
      "requests plugin: REPORT_VIEWER_REQUESTS \"1\" (and \"true\", the loader's bool) is on; \"\", \"0\" and unset are off",
      ["1", "true"].every((v) => requestsState({ processEnv: { REPORT_VIEWER_REQUESTS: v } }) === "on") &&
        ["", "0"].every((v) => requestsState({ processEnv: { REPORT_VIEWER_REQUESTS: v } }) === "off") &&
        requestsState() === "off",
    );
    check("requests plugin: the canonical SCRIPTORIUM_REQUESTS=1 is on",
      requestsState({ processEnv: { SCRIPTORIUM_REQUESTS: "1" } }) === "on");
    check("requests plugin: a .env.local (file layer) =1 is on on the primary only (2.11), in either spelling",
      requestsState({ fileEnv: { REPORT_VIEWER_REQUESTS: "1" } }) === "on" &&
        requestsState({ fileEnv: { SCRIPTORIUM_REQUESTS: "1" } }) === "on" &&
        ["dev", "probe"].every((mode) => requestsState({ fileEnv: { SCRIPTORIUM_REQUESTS: "1" }, mode }) === "off"));
    check("requests plugin: settings.json integrations.requests.enabled true is on; a shell =0 overrides it",
      requestsState({ settings: { integrations: { requests: { enabled: true } } } }) === "on" &&
        requestsState({ processEnv: { REPORT_VIEWER_REQUESTS: "0" }, settings: { integrations: { requests: { enabled: true } } } }) === "off");
    check("requests plugin: its test seam and reap knobs never turn it on",
      requestsState({ processEnv: { REPORT_VIEWER_REQUESTS_TEST: "1", REPORT_VIEWER_REQUESTS_REAP_MS: "1" } }) === "off");
    check("requests plugin: no isolated requirement (a probe-mode =1 is on)",
      requestsState({ processEnv: { REPORT_VIEWER_REQUESTS: "1" }, mode: "probe" }) === "on");
  }
  // The usage bar (phase 0 increment 0.8; a plugin since phase 3 increment
  // 3.9): one feature per provider over its own row, and a feature its row
  // turns on also turns the plugin on (enableByFeature). The guards are the old
  // claudeUsageEnabled and cursorUsageEnabled rules: an isolated instance reads
  // Claude only with the fake usage URL, Cursor only with the fixture.
  {
    const manifests = await loadPlugins();
    const usage = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {} };
      const row = pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((entry) => entry.id === "usage");
      const on = Object.entries(row?.features || {}).filter(([, feature]) => feature.state === "on").map(([name]) => name);
      return `${row?.state}:${on.sort().join(",")}`;
    };
    const URL_SEAM = { REPORT_VIEWER_CLAUDE_USAGE_URL: "http://127.0.0.1:9/usage" };
    const FIXTURE_SEAM = { REPORT_VIEWER_CURSOR_USAGE_FIXTURE: "/tmp/fx-cursor.json" };
    check("usage plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "usage"));
    check("usage plugin: {} is off with every feature, on both arms",
      usage() === "off:" && usage({ mode: "probe" }) === "off:" && usage({ processEnv: URL_SEAM, mode: "probe" }) === "off:");
    check("usage plugin: each provider's =1 (and \"true\") turns the plugin on with that feature and the defaults",
      ["1", "true"].every((v) => usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: v } }) === "on:anthropicAdminCost,claudeOauth,codex") &&
        usage({ processEnv: { REPORT_VIEWER_CURSOR_USAGE: "1" } }) === "on:anthropicAdminCost,codex,cursor" &&
        usage({ processEnv: { REPORT_VIEWER_CODEX_LIVE_USAGE: "1" } }) === "on:anthropicAdminCost,codex,codexLive",
      usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1" } }));
    check("usage plugin: the owner's three flags (canonical spelling too) are every feature on",
      usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1", REPORT_VIEWER_CURSOR_USAGE: "1", REPORT_VIEWER_CODEX_LIVE_USAGE: "1" } }) ===
        "on:anthropicAdminCost,claudeOauth,codex,codexLive,cursor" &&
        usage({ processEnv: { SCRIPTORIUM_CLAUDE_USAGE: "1", SCRIPTORIUM_CURSOR_USAGE: "1", SCRIPTORIUM_CODEX_LIVE_USAGE: "1" } }) ===
          "on:anthropicAdminCost,claudeOauth,codex,codexLive,cursor");
    check("usage plugin: a provider flag in .env.local (the file layer) or settings.json turns it on too",
      usage({ fileEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1" } }) === "on:anthropicAdminCost,claudeOauth,codex" &&
        usage({ settings: { integrations: { cursorUsage: { enabled: true } } } }) === "on:anthropicAdminCost,codex,cursor");
    check("usage plugin: a provider value the loader's bool reads as off (\"\", \"0\", \"no\", \"off\") leaves the plugin off",
      ["", "0", "no", "off"].every((v) => usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: v } }) === "off:"));
    check("usage plugin: its own SCRIPTORIUM_PLUGIN_USAGE=1 is the defaults alone (Codex rollouts, the cost line)",
      usage({ processEnv: { SCRIPTORIUM_PLUGIN_USAGE: "1" } }) === "on:anthropicAdminCost,codex");
    check("usage plugin: its own =0, or settings integrations.usage.enabled false, is off with every provider",
      usage({ processEnv: { SCRIPTORIUM_PLUGIN_USAGE: "0", REPORT_VIEWER_CLAUDE_USAGE: "1" } }) === "off:" &&
        usage({ processEnv: { REPORT_VIEWER_CURSOR_USAGE: "1" }, settings: { integrations: { usage: { enabled: false } } } }) === "off:");
    check("usage plugin: a provider's =0 turns that feature off, never the plugin",
      usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "0", REPORT_VIEWER_CURSOR_USAGE: "1" } }) === "on:anthropicAdminCost,codex,cursor");
    check("usage plugin: isolated, Claude needs the fake usage URL and Cursor the fixture (the plugin itself stays on)",
      usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1" }, mode: "probe" }) === "on:anthropicAdminCost,codex" &&
        usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1", ...URL_SEAM }, mode: "probe" }) === "on:anthropicAdminCost,claudeOauth,codex" &&
        usage({ processEnv: { REPORT_VIEWER_CURSOR_USAGE: "1" }, mode: "dev" }) === "on:anthropicAdminCost,codex" &&
        usage({ processEnv: { REPORT_VIEWER_CURSOR_USAGE: "1", ...FIXTURE_SEAM }, mode: "dev" }) === "on:anthropicAdminCost,codex,cursor");
    check("usage plugin: the seams are not interchangeable (Claude's URL never lets Cursor run, nor the reverse)",
      usage({ processEnv: { REPORT_VIEWER_CURSOR_USAGE: "1", ...URL_SEAM }, mode: "probe" }) === "on:anthropicAdminCost,codex" &&
        usage({ processEnv: { REPORT_VIEWER_CLAUDE_USAGE: "1", ...FIXTURE_SEAM }, mode: "probe" }) === "on:anthropicAdminCost,codex");
    check("usage plugin: codexLive has no isolated wall (bootProbeServer blanks its flag instead)",
      usage({ processEnv: { REPORT_VIEWER_CODEX_LIVE_USAGE: "1" }, mode: "probe" }) === "on:anthropicAdminCost,codex,codexLive");
  }
  // The WhatsApp unread chip (phase 0 increment 0.8; a plugin since phase 3
  // increment 3.6): config.js's old whatsappEnabled table over the manifest's
  // rule. The primary reads the real store; an isolated instance's =1 needs
  // BOTH fixture paths (liveData), so it never reads the real chat database or
  // the own-number plist. The shell, settings.json or (2.11) an env-file line
  // on the primary only.
  {
    const manifests = await loadPlugins();
    const whatsapp = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary", apps = {} } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {}, apps };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "whatsapp")?.state;
    };
    const on = { REPORT_VIEWER_WHATSAPP: "1" };
    const fx = { REPORT_VIEWER_WHATSAPP_DB: "/tmp/fx.sqlite", REPORT_VIEWER_WHATSAPP_PREFS: "/tmp/fx.plist" };
    const canonicalFx = { SCRIPTORIUM_WHATSAPP_DB: "/tmp/fx.sqlite", SCRIPTORIUM_WHATSAPP_PREFS: "/tmp/fx.plist" };
    check("whatsapp plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "whatsapp"));
    check("whatsapp plugin: {} is off on both arms, fixtures or not",
      whatsapp() === "off" && whatsapp({ mode: "probe" }) === "off" && whatsapp({ processEnv: fx, mode: "probe" }) === "off");
    check("whatsapp plugin: =1 on the primary is on (no fixture needed), in either spelling",
      whatsapp({ processEnv: on }) === "on" && whatsapp({ processEnv: { SCRIPTORIUM_WHATSAPP: "1" } }) === "on" &&
        whatsapp({ processEnv: { ...on, ...fx } }) === "on");
    check("whatsapp plugin: =1 on an isolated instance is on with both fixture paths (either spelling)",
      whatsapp({ processEnv: { ...on, ...fx }, mode: "probe" }) === "on" &&
        whatsapp({ processEnv: { ...on, ...canonicalFx }, mode: "dev" }) === "on" &&
        whatsapp({ processEnv: on, fileEnv: canonicalFx, mode: "probe" }) === "on");
    check("whatsapp plugin: =1 on an isolated instance with one fixture path, or neither, stays off (isolated)",
      whatsapp({ processEnv: on, mode: "probe" }) === "off" &&
        whatsapp({ processEnv: { ...on, REPORT_VIEWER_WHATSAPP_DB: fx.REPORT_VIEWER_WHATSAPP_DB }, mode: "probe" }) === "off" &&
        whatsapp({ processEnv: { ...on, REPORT_VIEWER_WHATSAPP_PREFS: fx.REPORT_VIEWER_WHATSAPP_PREFS }, mode: "dev" }) === "off" &&
        whatsapp({ processEnv: { ...on, REPORT_VIEWER_WHATSAPP_DB: "", REPORT_VIEWER_WHATSAPP_PREFS: "" }, mode: "probe" }) === "off");
    check("whatsapp plugin: a .env.local (file layer) =1 is on on the primary only (2.11), in either spelling; never isolated, fixtures or not",
      whatsapp({ fileEnv: on }) === "on" && whatsapp({ fileEnv: { SCRIPTORIUM_WHATSAPP: "1" } }) === "on" &&
        whatsapp({ fileEnv: { ...on, ...fx }, mode: "probe" }) === "off" &&
        whatsapp({ fileEnv: { SCRIPTORIUM_WHATSAPP: "1" }, processEnv: canonicalFx, mode: "dev" }) === "off");
    check("whatsapp plugin: settings.json integrations.whatsapp.enabled true is on; a shell =0 overrides it",
      whatsapp({ settings: { integrations: { whatsapp: { enabled: true } } } }) === "on" &&
        whatsapp({ processEnv: { REPORT_VIEWER_WHATSAPP: "0" }, settings: { integrations: { whatsapp: { enabled: true } } } }) === "off");
    check("whatsapp plugin: \"0\" and \"\" are off; \"true\" (the loader's bool) is on, as the env view already made it before 3.6",
      ["0", ""].every((v) => whatsapp({ processEnv: { REPORT_VIEWER_WHATSAPP: v } }) === "off") &&
        whatsapp({ processEnv: { REPORT_VIEWER_WHATSAPP: "true" } }) === "on");
    check("whatsapp plugin: its test seams never turn it on",
      whatsapp({ processEnv: { ...fx, REPORT_VIEWER_WHATSAPP_APP_RUNNING: "1", REPORT_VIEWER_WHATSAPP_OPEN_LOG: "/tmp/fx-open.log" } }) === "off");
    check("whatsapp plugin: the app installed or not, =1 is on (app:WhatsApp is optional: the store is a file)",
      whatsapp({ processEnv: on }) === "on" &&
        whatsapp({ processEnv: on, apps: { WhatsApp: "/Applications/WhatsApp.app" } }) === "on" &&
        whatsapp({ processEnv: { ...on, ...fx }, mode: "probe" }) === "on");
  }
  // The WeChat unread chip (phase 0 increment 0.8; a plugin since phase 3
  // increment 3.7): config.js's old wechatEnabled table over the manifest's
  // rule. The primary reads the real Dock badge; an isolated instance's =1
  // needs the fixture (liveData), which also stands in for lsappinfo; macOS only.
  // The flag may live in .env.local (no shellOnly): a bare count is all it reads.
  {
    const manifests = await loadPlugins();
    const LSAPPINFO = { lsappinfo: { path: "/usr/bin/lsappinfo" } };
    const wechatRow = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary", platform = "darwin", tools = LSAPPINFO } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform, tools, apps: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "wechat");
    };
    const wechat = (input) => wechatRow(input)?.state;
    const on = { REPORT_VIEWER_WECHAT: "1" };
    const fx = { REPORT_VIEWER_WECHAT_FIXTURE: "/tmp/fx-wechat.json" };
    check("wechat plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "wechat"));
    check("wechat plugin: {} is off on both arms, fixture or not",
      wechat() === "off" && wechat({ mode: "probe" }) === "off" && wechat({ processEnv: fx, mode: "probe" }) === "off");
    check("wechat plugin: =1 on the primary is on (no fixture needed), in either spelling, from the shell or .env.local",
      wechat({ processEnv: on }) === "on" && wechat({ processEnv: { SCRIPTORIUM_WECHAT: "1" } }) === "on" &&
        wechat({ processEnv: { ...on, ...fx } }) === "on" && wechat({ fileEnv: on }) === "on");
    check("wechat plugin: =1 on an isolated instance is on with the fixture (either spelling, either layer)",
      wechat({ processEnv: { ...on, ...fx }, mode: "probe" }) === "on" &&
        wechat({ processEnv: { ...on, SCRIPTORIUM_WECHAT_FIXTURE: "/tmp/fx-wechat.json" }, mode: "dev" }) === "on" &&
        wechat({ processEnv: on, fileEnv: fx, mode: "probe" }) === "on");
    {
      const bare = wechatRow({ processEnv: on, mode: "probe" });
      check("wechat plugin: =1 on an isolated instance without the fixture (or a blank one) stays off (isolated)",
        bare?.state === "off" && /^isolated/.test(bare.reason) &&
          wechat({ processEnv: { ...on, REPORT_VIEWER_WECHAT_FIXTURE: "" }, mode: "probe" }) === "off",
        JSON.stringify(bare));
    }
    check("wechat plugin: settings.json integrations.wechat.enabled true is on; a shell =0 overrides it",
      wechat({ settings: { integrations: { wechat: { enabled: true } } } }) === "on" &&
        wechat({ processEnv: { REPORT_VIEWER_WECHAT: "0" }, settings: { integrations: { wechat: { enabled: true } } } }) === "off");
    check("wechat plugin: \"0\" and \"\" are off; \"true\" (the loader's bool) is on, as the env view already made it before 3.7",
      ["0", ""].every((v) => wechat({ processEnv: { REPORT_VIEWER_WECHAT: v } }) === "off") &&
        wechat({ processEnv: { REPORT_VIEWER_WECHAT: "true" } }) === "on");
    check("wechat plugin: its test seams never turn it on",
      wechat({ processEnv: { ...fx, REPORT_VIEWER_WECHAT_OPEN_LOG: "/tmp/fx-open.log" } }) === "off");
    {
      // 3.7's platform guard: elsewhere it is unavailable, never a chip that
      // turns red after three failed lsappinfo reads.
      const linux = wechatRow({ processEnv: on, platform: "linux" });
      const noTool = wechatRow({ processEnv: on, tools: {} });
      check("wechat plugin: on Linux, unavailable (platform), fixture or not",
        linux?.state === "unavailable" && /platform/.test(linux.reason) &&
          wechat({ processEnv: { ...on, ...fx }, platform: "linux", mode: "probe" }) === "unavailable",
        JSON.stringify(linux));
      check("wechat plugin: no lsappinfo is unavailable unless the fixture stands in for it",
        noTool?.state === "unavailable" && /lsappinfo/.test(noTool.reason) &&
          wechat({ processEnv: { ...on, ...fx }, tools: {} }) === "on" && wechat({ processEnv: { ...on, ...fx }, tools: {}, mode: "probe" }) === "on",
        JSON.stringify(noTool));
    }
  }

  // Window descriptions (phase 0 increment 0.8; a plugin since phase 3
  // increment 3.14): its manifest's enable rule over the loader's layers. The
  // guard is config.js's old windowDescriptionsEnabled: the "fixture" is an
  // explicit describer binary, so a bare =1 never spends real quota or sends a
  // transcript from a probe boot (the plugin's probe-window-descriptions-plugin
  // pins the guard itself).
  {
    const manifests = await loadPlugins();
    const describeRow = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "window-descriptions");
    };
    const describe = (input) => describeRow(input)?.state;
    const SEAM = { REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: "/tmp/fx-codex" };
    check("window-descriptions plugin: the manifest is found by the index scan",
      manifests.some((entry) => entry.manifest?.id === "window-descriptions"));
    check("window-descriptions plugin: {} is off on both arms, and the seam alone never turns it on",
      describe() === "off" && describe({ mode: "probe" }) === "off" && describe({ processEnv: SEAM, mode: "probe" }) === "off" &&
        describe({ processEnv: SEAM }) === "off");
    check("window-descriptions plugin: live, =1 (and \"true\", the loader's bool, and the canonical spelling) is on; \"\", \"0\", \"no\", \"off\" are off",
      ["1", "true"].every((v) => describe({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: v } }) === "on") &&
        describe({ processEnv: { SCRIPTORIUM_WINDOW_DESCRIPTIONS: "1" } }) === "on" &&
        ["", "0", "no", "off"].every((v) => describe({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: v } }) === "off"));
    {
      const walled = describeRow({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1" }, mode: "probe" });
      check("window-descriptions plugin: isolated, =1 needs the describer seam (off by its guard without it)",
        walled?.state === "off" && /^guard: an isolated instance needs REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX/.test(walled.reason) &&
          describe({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1", ...SEAM }, mode: "probe" }) === "on" &&
          describe({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1" }, mode: "dev" }) === "off",
        JSON.stringify(walled));
    }
    check("window-descriptions plugin: a .env.local (file layer) =1 or settings.json true is on live; a shell =0 overrides settings",
      describe({ fileEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1" } }) === "on" &&
        describe({ settings: { integrations: { windowDescriptions: { enabled: true } } } }) === "on" &&
        describe({ processEnv: { REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0" }, settings: { integrations: { windowDescriptions: { enabled: true } } } }) === "off");
  }

  // Reviews (phase 0 increment 0.8; a plugin since phase 3 increment 3.15):
  // its manifest's enable rule over the loader's layers. The guard is
  // config.js's old prReviewsEnabled: the "fixture" is an explicit gh (the
  // probes' fake), so an isolated =1 never polls the real account (the
  // plugin's probe-pr-reviews-plugin pins the guard itself).
  {
    const manifests = await loadPlugins();
    const reviewsRow = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "pr-reviews");
    };
    const reviews = (input) => reviewsRow(input)?.state;
    const SEAM = { REPORT_VIEWER_PR_REVIEWS_GH: "/tmp/fx-gh" };
    check("pr-reviews plugin: the manifest is found by the index scan",
      manifests.some((entry) => entry.manifest?.id === "pr-reviews"));
    check("pr-reviews plugin: {} is off on both arms, and the _GH seam alone never turns it on",
      reviews() === "off" && reviews({ mode: "probe" }) === "off" && reviews({ processEnv: SEAM, mode: "probe" }) === "off" &&
        reviews({ processEnv: SEAM }) === "off");
    check("pr-reviews plugin: live, =1 (and \"true\", the loader's bool, and the canonical spelling) is on; \"\", \"0\", \"no\", \"off\" are off",
      ["1", "true"].every((v) => reviews({ processEnv: { REPORT_VIEWER_PR_REVIEWS: v } }) === "on") &&
        reviews({ processEnv: { SCRIPTORIUM_PR_REVIEWS: "1" } }) === "on" &&
        ["", "0", "no", "off"].every((v) => reviews({ processEnv: { REPORT_VIEWER_PR_REVIEWS: v } }) === "off"));
    {
      const walled = reviewsRow({ processEnv: { REPORT_VIEWER_PR_REVIEWS: "1" }, mode: "probe" });
      check("pr-reviews plugin: isolated, =1 needs the _GH seam (off by its guard without it)",
        walled?.state === "off" && /^guard: an isolated instance polls GitHub only through its _GH probe seam/.test(walled.reason) &&
          reviews({ processEnv: { REPORT_VIEWER_PR_REVIEWS: "1", ...SEAM }, mode: "probe" }) === "on" &&
          reviews({ processEnv: { REPORT_VIEWER_PR_REVIEWS: "1" }, mode: "dev" }) === "off",
        JSON.stringify(walled));
    }
    check("pr-reviews plugin: a .env.local (file layer) =1 or settings.json true is on live; a shell =0 overrides settings",
      reviews({ fileEnv: { REPORT_VIEWER_PR_REVIEWS: "1" } }) === "on" &&
        reviews({ settings: { integrations: { prReviews: { enabled: true } } } }) === "on" &&
        reviews({ processEnv: { REPORT_VIEWER_PR_REVIEWS: "0" }, settings: { integrations: { prReviews: { enabled: true } } } }) === "off");
  }


  // The report watcher (phase 0 increment 0.12's reportsConfig; a plugin since
  // phase 3 increment 3.13): REPORTS_DIR set is its enable alias, =0 its kill
  // switch, and its guard is reportsConfig's root rule, so =1 or settings true
  // without a root watch nothing.
  {
    const manifests = await loadPlugins();
    const describeRow = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "report-watcher");
    };
    const describe = (input) => describeRow(input)?.state;
    const ROOT = { REPORTS_DIR: "/fx/reports" };
    const settingsOn = { integrations: { reportWatch: { enabled: true } } };
    check("report-watcher plugin: the manifest is found by the index scan",
      manifests.some((entry) => entry.manifest?.id === "report-watcher"));
    check("report-watcher plugin: no REPORTS_DIR (unset or \"\") is off on every arm; REPORTS_DIR set is on, live and isolated, from the shell or the env file",
      describe() === "off" && describe({ mode: "probe" }) === "off" && describe({ processEnv: { REPORTS_DIR: "" } }) === "off" &&
        describe({ processEnv: ROOT }) === "on" && describe({ processEnv: ROOT, mode: "probe" }) === "on" &&
        describe({ fileEnv: ROOT }) === "on");
    check("report-watcher plugin: =0 (either spelling, either layer) turns a configured root off",
      describe({ processEnv: { ...ROOT, REPORT_VIEWER_REPORTS_WATCH: "0" } }) === "off" &&
        describe({ processEnv: { ...ROOT, SCRIPTORIUM_REPORTS_WATCH: "0" } }) === "off" &&
        describe({ processEnv: ROOT, fileEnv: { REPORT_VIEWER_REPORTS_WATCH: "0" } }) === "off");
    {
      const rootless = describeRow({ processEnv: { REPORT_VIEWER_REPORTS_WATCH: "1" } });
      check("report-watcher plugin: =1 or settings.json true without a root is off by its guard; with one, on",
        rootless?.state === "off" && /^guard: no reports root/.test(rootless.reason) &&
          describe({ settings: settingsOn }) === "off" &&
          describe({ processEnv: { ...ROOT, REPORT_VIEWER_REPORTS_WATCH: "1" } }) === "on",
        JSON.stringify(rootless));
    }
    {
      // 3.13's accepted deviation, and the reason featureReport reads it by.
      const overStored = describeRow({ processEnv: ROOT, settings: { integrations: { reportWatch: { enabled: false } } } });
      check("report-watcher plugin: an env REPORTS_DIR beats a stored false (on, reason \"env REPORTS_DIR\"); with no env root a stored false is off",
        overStored?.state === "on" && overStored.reason === "env REPORTS_DIR" &&
          describe({ settings: { integrations: { reportWatch: { enabled: false } } } }) === "off",
        JSON.stringify(overStored));
    }
  }

  // The Linear desktop open (config.js's linearDesktopOpenEnabled until the
  // linear plugin's desktopOpen feature, phase 3 increment 3.11): its row (=1,
  // "true", the loader's bool, the canonical spelling, a .env.local line or
  // settings.json) over the guard (the primary, macOS). No isolated arm: no
  // value opts an isolated instance in. The plugin itself is liveSetting
  // (always registered; only its row's =0 turns it off, and the feature with it).
  {
    const manifests = await loadPlugins();
    const linear = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary", platform = "darwin" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const row = pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps: { platform, tools: {} }, mode })
        .find((entry) => entry.id === "linear");
      return `${row?.state}:${row?.features?.desktopOpen?.state}`;
    };
    const ON = { REPORT_VIEWER_LINEAR_DESKTOP_OPEN: "1" };
    check("linear plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "linear"));
    check("linear plugin: {} is on (liveSetting) with desktopOpen off, on both arms",
      linear() === "on:off" && linear({ mode: "probe" }) === "on:off");
    check("linear plugin: desktopOpen =1 (\"true\", the canonical spelling, a .env.local line, settings.json true) on the primary on macOS is on",
      ["1", "true"].every((v) => linear({ processEnv: { REPORT_VIEWER_LINEAR_DESKTOP_OPEN: v } }) === "on:on") &&
        linear({ processEnv: { SCRIPTORIUM_LINEAR_DESKTOP_OPEN: "1" } }) === "on:on" &&
        linear({ fileEnv: ON }) === "on:on" &&
        linear({ settings: { integrations: { linearDesktopOpen: { enabled: true } } } }) === "on:on");
    check("linear plugin: desktopOpen \"\" or \"0\" is off, and a shell =0 beats settings.json true",
      ["", "0"].every((v) => linear({ processEnv: { REPORT_VIEWER_LINEAR_DESKTOP_OPEN: v } }) === "on:off") &&
        linear({ processEnv: { REPORT_VIEWER_LINEAR_DESKTOP_OPEN: "0" }, settings: { integrations: { linearDesktopOpen: { enabled: true } } } }) === "on:off");
    check("linear plugin: desktopOpen =1 off macOS, or on an isolated instance (dev.sh's DEV_ALLOW_UPSTREAM and the _LOG seam included), is off",
      linear({ processEnv: ON, platform: "linux" }) === "on:off" &&
        ["probe", "dev"].every((mode) => linear({ processEnv: ON, mode }) === "on:off") &&
        linear({ processEnv: { ...ON, SCRIPTORIUM_DEV_ALLOW_UPSTREAM: "1", REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG: "/tmp/fx-open.log" }, mode: "dev" }) === "on:off");
    check("linear plugin: another app's desktop-open flag is not this one's",
      ["REPORT_VIEWER_SLACK_DESKTOP_OPEN", "REPORT_VIEWER_NOTION_DESKTOP_OPEN"]
        .every((key) => linear({ processEnv: { [key]: "1" } }) === "on:off"));
    check("linear plugin: SCRIPTORIUM_LINEAR=0 turns the plugin and its desktopOpen off",
      linear({ processEnv: { SCRIPTORIUM_LINEAR: "0", ...ON } }) === "off:off");
  }

  // The google plugin (phase 3 increment 3.10): liveSetting over its own
  // env-only row (integrations.google.enabled, SCRIPTORIUM_PLUGIN_GOOGLE), so
  // only an env =0 turns it off; its gmail and gcal features are a boot
  // snapshot of their Phase 2 rows, which never turn the plugin off.
  {
    const manifests = await loadPlugins();
    const google = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings, schema: SCHEMA, mode });
      const row = pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps: { platform: "darwin", tools: {} }, mode })
        .find((entry) => entry.id === "google");
      return `${row?.state}:${row?.features?.gmail?.state}:${row?.features?.gcal?.state}`;
    };
    check("google plugin: the manifest is found by the index scan", manifests.some((entry) => entry.manifest?.id === "google"));
    check("google plugin: {} is on (liveSetting) with its gmail and gcal features off, on both arms",
      google() === "on:off:off" && google({ mode: "probe" }) === "on:off:off");
    check("google plugin: settings.json integrations.gmail.enabled (or SCRIPTORIUM_GMAIL=1) reads feature gmail on, gcal likewise; the plugin on either way",
      google({ settings: { integrations: { gmail: { enabled: true } } } }) === "on:on:off" &&
        google({ processEnv: { SCRIPTORIUM_GMAIL: "1" } }) === "on:on:off" &&
        google({ settings: { integrations: { gcal: { enabled: true } } } }) === "on:off:on" &&
        google({ processEnv: { REPORT_VIEWER_GCAL: "1" } }) === "on:off:on");
    check("google plugin: SCRIPTORIUM_GMAIL=0 and SCRIPTORIUM_GCAL=0 keep the plugin on",
      google({ processEnv: { SCRIPTORIUM_GMAIL: "0", SCRIPTORIUM_GCAL: "0" } }) === "on:off:off");
    check("google plugin: SCRIPTORIUM_PLUGIN_GOOGLE=0 (REPORT_VIEWER_PLUGIN_GOOGLE=0, a .env.local line) turns it off; =1 or unset is on",
      google({ processEnv: { SCRIPTORIUM_PLUGIN_GOOGLE: "0" } }).startsWith("off:") &&
        google({ processEnv: { REPORT_VIEWER_PLUGIN_GOOGLE: "0" } }).startsWith("off:") &&
        google({ fileEnv: { SCRIPTORIUM_PLUGIN_GOOGLE: "0" } }).startsWith("off:") &&
        google({ processEnv: { SCRIPTORIUM_PLUGIN_GOOGLE: "1" } }).startsWith("on:"));
    const googleRow = SCHEMA.find((row) => row.key === "integrations.google.enabled");
    check("google plugin: its row is env-only (settings.json never holds it), and a stored false there leaves the plugin on",
      Boolean(googleRow) && !googleRow.sources.includes("settings") &&
        google({ settings: { integrations: { google: { enabled: false } } } }).startsWith("on:"));
  }

  // Ticket worktrees (phase 0 increment 0.8's =1 opt-in; a plugin since phase
  // 3 increment 3.12): config.js's old ticketWorktreesEnabled table over the
  // manifest's rule. No isolated requirement, so a probe or dev =1 is on too;
  // settings.json's integrations.ticketWorktrees.enabled asks for it as well.
  {
    const manifests = await loadPlugins();
    const ticket = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: { git: { path: "/usr/bin/git" } }, apps: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "ticket-worktrees")?.state;
    };
    const on = { REPORT_VIEWER_TICKET_WORKTREES: "1" };
    check("ticket-worktrees plugin: the manifest is found by the index scan",
      manifests.some((entry) => entry.manifest?.id === "ticket-worktrees"));
    check("ticket-worktrees plugin: {} is off on both arms",
      ticket() === "off" && ticket({ mode: "probe" }) === "off" && ticket({ mode: "dev" }) === "off");
    check("ticket-worktrees plugin: a shell =1 is on, live or isolated, in either spelling; an env file's on the primary only (2.11)",
      ticket({ processEnv: on }) === "on" && ticket({ processEnv: on, mode: "probe" }) === "on" &&
        ticket({ processEnv: { SCRIPTORIUM_TICKET_WORKTREES: "1" } }) === "on" && ticket({ fileEnv: on }) === "on" &&
        ticket({ fileEnv: on, mode: "dev" }) === "off");
    check("ticket-worktrees plugin: settings.json's integrations.ticketWorktrees.enabled true is on; =0 is off",
      ticket({ settings: { integrations: { ticketWorktrees: { enabled: true } } } }) === "on" &&
        ticket({ processEnv: { REPORT_VIEWER_TICKET_WORKTREES: "0" } }) === "off");
  }

  // cswap routing (a plugin since phase 3 increment 3.18): its manifest's
  // enable rule over the loader's layers. The guard is config.js's old
  // claudeAccountsEnabled past its =1: an isolated =1 also needs an explicit
  // REPORT_VIEWER_CSWAP_PATH, and the file must exist. Every row here names an
  // explicit path or never reaches the guard, so nothing stats the user's cswap
  // (the plugin's probe-cswap-accounts-plugin pins the guard with home/exists seams).
  {
    const manifests = await loadPlugins();
    const fakeCswap = path.join(tmp, "fx-cswap");
    fsSync.writeFileSync(fakeCswap, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const cswapRow = ({ processEnv = {}, fileEnv = {}, settings = {}, mode = "primary" } = {}) => {
      const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
      const caps = { platform: "darwin", tools: {} };
      return pluginStates({ manifests, resolved, settings: settingsAdapter(settings), caps, mode })
        .find((row) => row.id === "cswap-accounts");
    };
    const cswap = (input) => cswapRow(input)?.state;
    const SEAM = { REPORT_VIEWER_CSWAP_PATH: fakeCswap };
    const MISSING = { REPORT_VIEWER_CSWAP_PATH: path.join(tmp, "no-such-cswap") };
    if (!manifests.some((entry) => entry.manifest?.id === "cswap-accounts")) {
      check("cswap-accounts plugin: absent (a published tree), so there is no row", cswapRow() === undefined);
    } else {
      check("cswap-accounts plugin: {} is off on both arms, and the explicit path alone never turns it on",
        cswap({ processEnv: SEAM }) === "off" && cswap({ mode: "probe" }) === "off" && cswap({ processEnv: SEAM, mode: "probe" }) === "off");
      check("cswap-accounts plugin: live, =1 (and \"true\", the loader's bool, the canonical spelling and a .env.local =1) with an existing cswap is on; \"\", \"0\", \"no\", \"off\" are off",
        ["1", "true"].every((v) => cswap({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: v, ...SEAM } }) === "on") &&
          cswap({ processEnv: { SCRIPTORIUM_CLAUDE_ACCOUNTS: "1", ...SEAM } }) === "on" &&
          cswap({ fileEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "1" }, processEnv: SEAM }) === "on" &&
          ["", "0", "no", "off"].every((v) => cswap({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: v, ...SEAM } }) === "off"));
      {
        const missing = cswapRow({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "1", ...MISSING } });
        const walled = cswapRow({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "1" }, mode: "probe" });
        check("cswap-accounts plugin: =1 with a missing cswap file is off by its guard; isolated, =1 needs the explicit path",
          missing?.state === "off" && /^guard: no cswap file/.test(missing.reason) &&
            walled?.state === "off" && /^guard: an isolated instance needs REPORT_VIEWER_CSWAP_PATH/.test(walled.reason) &&
            cswap({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "1", ...SEAM }, mode: "probe" }) === "on" &&
            cswap({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "1", ...MISSING }, mode: "dev" }) === "off",
          JSON.stringify({ missing, walled }));
      }
      check("cswap-accounts plugin: settings.json true is on live; a shell =0 overrides it",
        cswap({ processEnv: SEAM, settings: { integrations: { claudeAccounts: { enabled: true } } } }) === "on" &&
          cswap({ processEnv: { REPORT_VIEWER_CLAUDE_ACCOUNTS: "0", ...SEAM }, settings: { integrations: { claudeAccounts: { enabled: true } } } }) === "off");
    }
  }

  // The sleep inhibitor: off | ac (=1: `caffeinate -i`, AC power only) |
  // display (=display: the pre-0.8 `-d -i`), live only.
  {
    const mode = (v, live) => sleepInhibitorMode(v === undefined ? {} : { REPORT_VIEWER_SLEEP_INHIBITOR: v }, live);
    check("sleepInhibitorMode: {} is off on the live instance", mode(undefined, true) === "off");
    check("sleepInhibitorMode: =1 on the live instance is ac", mode("1", true) === "ac");
    check("sleepInhibitorMode: =display on the live instance is display", mode("display", true) === "display");
    check(
      "sleepInhibitorMode: an isolated instance is off whatever the value (live only)",
      [undefined, "1", "display", "0", ""].every((v) => mode(v, false) === "off"),
    );
    check(
      "sleepInhibitorMode: any other value is off on the live instance",
      ["0", "", "true", "yes", " 1", "DISPLAY", "display "].every((v) => mode(v, true) === "off"),
    );
    check("sleepInhibitorMode: a truthy non-boolean liveInstance is not live", mode("display", "1") === "off" && mode("1", 1) === "off");
  }

  // The English stop-text classifier (phase 3 increment 3.23): off in any case
  // and padding is off; unset, empty, english or any other value is english.
  {
    const rule = (v) => agentStopClassifier(v === undefined ? {} : { REPORT_VIEWER_AGENT_STOP_CLASSIFIER: v });
    check("agentStopClassifier: unset, empty, english and junk are english",
      [undefined, "", "english", "ENGLISH", "0", "french", "of"].every((v) => rule(v) === "english"));
    check("agentStopClassifier: off, OFF and ' off ' are off", ["off", "OFF", " off "].every((v) => rule(v) === "off"));
    check("agentStopClassifier: a SCRIPTORIUM_ key is not read directly (the loader resolves it into ENV)",
      agentStopClassifier({ SCRIPTORIUM_AGENT_STOP_CLASSIFIER: "off" }) === "english");
  }

  // The new names (0.8): config.js computes each from ENV, where the loader
  // resolved either spelling under the internal name (2.12 deleted the fold).
  {
    const launched = {
      SCRIPTORIUM_SLEEP_INHIBITOR: "display",
      SCRIPTORIUM_AGENT_STOP_CLASSIFIER: "off",
    };
    const resolved = resolvedEnv(launched);
    check(
      "the new names' canonical SCRIPTORIUM_ spelling reaches each rule through the loader (config.js's ENV)",
      sleepInhibitorMode(resolved, true) === "display" && agentStopClassifier(resolved) === "off",
    );
  }

  // AGENT_STOP_CLASSIFIER through a real import (a probe-mode child on a scratch
  // state dir): config.js computes it from the resolved config (ENV), so its
  // schema row (agents.stopClassifier) must exist for either spelling, the
  // shell's or an env file's, to reach it; a value the row refuses is english
  // with an invalid diagnostic.
  {
    const configUrl = pathToFileURL(modulePath("config")).href;
    const classifierFile = path.join(tmp, "stop-classifier.env");
    fsSync.writeFileSync(classifierFile, "SCRIPTORIUM_AGENT_STOP_CLASSIFIER=off\n");
    const importClassifier = (env) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
      `import(${JSON.stringify(configUrl)}).then((c) => process.stdout.write(JSON.stringify({ value: c.AGENT_STOP_CLASSIFIER, ` +
        `codes: c.CONFIG_DIAGNOSTICS.filter((d) => d.key === "agents.stopClassifier").map((d) => d.code) })));`,
    ], {
      encoding: "utf8",
      env: {
        HOME: path.join(tmp, "stop-classifier-home"), PATH: process.env.PATH || "", SCRIPTORIUM_MODE: "probe",
        REPORT_VIEWER_STATE_DIR: path.join(tmp, "stop-classifier-state"), REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env,
      },
    }));
    const unset = importClassifier({});
    check("AGENT_STOP_CLASSIFIER (real import): unset is english", unset.value === "english" && unset.codes.length === 0,
      JSON.stringify(unset));
    check("AGENT_STOP_CLASSIFIER (real import): SCRIPTORIUM_AGENT_STOP_CLASSIFIER=off is off",
      importClassifier({ SCRIPTORIUM_AGENT_STOP_CLASSIFIER: "off" }).value === "off");
    check("AGENT_STOP_CLASSIFIER (real import): the legacy REPORT_VIEWER_ spelling is off",
      importClassifier({ REPORT_VIEWER_AGENT_STOP_CLASSIFIER: "off" }).value === "off");
    check("AGENT_STOP_CLASSIFIER (real import): OFF in any case is off",
      importClassifier({ SCRIPTORIUM_AGENT_STOP_CLASSIFIER: "OFF" }).value === "off");
    check("AGENT_STOP_CLASSIFIER (real import): an env file's line is off",
      importClassifier({ REPORT_VIEWER_ENV_FILES: classifierFile }).value === "off");
    const junk = importClassifier({ SCRIPTORIUM_AGENT_STOP_CLASSIFIER: "french" });
    check("AGENT_STOP_CLASSIFIER (real import): any other value is english, with an invalid diagnostic",
      junk.value === "english" && junk.codes.includes("invalid"), JSON.stringify(junk));
  }

  // agents.stateMode (4.26) through a real import (a probe-mode child on its own
  // scratch state dir): server.js reads it once at boot with SETTINGS.live, so a
  // settings.json value counts and an env line beats it. A shell-only row: an
  // env file's line is ignored with a file-forbidden diagnostic. A new
  // settings.json never holds the key (settingsCreate false), so a later
  // default reaches the install.
  {
    const configUrl = pathToFileURL(modulePath("config")).href;
    const stateFile = path.join(tmp, "agent-state.env");
    fsSync.writeFileSync(stateFile, "SCRIPTORIUM_AGENT_STATE=hooks\n");
    let dirs = 0;
    const importStateMode = (env, settings = null) => {
      const stateDir = path.join(tmp, `agent-state-${(dirs += 1)}`);
      fsSync.mkdirSync(stateDir, { recursive: true });
      if (settings) fsSync.writeFileSync(path.join(stateDir, "settings.json"), JSON.stringify({ version: 1, ...settings }));
      return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
        `import(${JSON.stringify(configUrl)}).then((c) => process.stdout.write(JSON.stringify({ value: c.live("agents.stateMode"), ` +
          "created: Object.hasOwn(c.SETTINGS.current().agents ?? {}, \"stateMode\"), " +
          "codes: c.CONFIG_DIAGNOSTICS.filter((d) => d.key === \"agents.stateMode\").map((d) => d.code) })));",
      ], {
        encoding: "utf8",
        env: {
          HOME: path.join(tmp, "agent-state-home"), PATH: process.env.PATH || "", SCRIPTORIUM_MODE: "probe",
          REPORT_VIEWER_STATE_DIR: stateDir, REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env,
        },
      }));
    };
    const legacySettings = { agents: { stateMode: "legacy" } };
    const unset = importStateMode({});
    check("agents.stateMode (real import): unset is shadow, and the provisional settings.json leaves the key out",
      unset.value === "shadow" && unset.codes.length === 0 && unset.created === false, JSON.stringify(unset));
    check("agents.stateMode (real import): SCRIPTORIUM_AGENT_STATE=hooks is hooks",
      importStateMode({ SCRIPTORIUM_AGENT_STATE: "hooks" }).value === "hooks");
    check("agents.stateMode (real import): the legacy REPORT_VIEWER_ spelling (=legacy) is legacy",
      importStateMode({ REPORT_VIEWER_AGENT_STATE: "legacy" }).value === "legacy");
    check("agents.stateMode (real import): LEGACY in any case is legacy",
      importStateMode({ SCRIPTORIUM_AGENT_STATE: "LEGACY" }).value === "legacy");
    const junk = importStateMode({ SCRIPTORIUM_AGENT_STATE: "french" });
    check("agents.stateMode (real import): any other value is shadow, with an invalid diagnostic",
      junk.value === "shadow" && junk.codes.includes("invalid"), JSON.stringify(junk));
    const fileLine = importStateMode({ REPORT_VIEWER_ENV_FILES: stateFile });
    check("agents.stateMode (real import): an env file's line is ignored (shadow), with a file-forbidden diagnostic",
      fileLine.value === "shadow" && fileLine.codes.includes("file-forbidden"), JSON.stringify(fileLine));
    check("agents.stateMode (real import): a settings.json value (legacy) is legacy",
      importStateMode({}, legacySettings).value === "legacy");
    check("agents.stateMode (real import): the env (hooks) beats a settings.json value (legacy)",
      importStateMode({ SCRIPTORIUM_AGENT_STATE: "hooks" }, legacySettings).value === "hooks");
    check("agents.stateMode (real import): a blank env value (probe-lib's) pins the default over a settings.json value",
      importStateMode({ SCRIPTORIUM_AGENT_STATE: "" }, legacySettings).value === "shadow");
  }

  // The constants a real import computes, in a child with a scrubbed env (no
  // inherited flag, an empty env file, a fixture HOME).
  // Importing config.js is stat-only (no write, no spawn, no listen), so the
  // live arm is just a clone's import (since 2.11 the mode follows the
  // checkout: SCRIPTORIUM_TEST_ASSUME_CLONE=1 pins a clone, as probes run in
  // worktrees) on the default state dir.
  // The owner-safe flip: with the owner's keys the live arm keeps everything
  // on; with none (a stranger's `npm start`) everything is off; and the owner's
  // keys on an isolated instance turn on only what has no isolated requirement.
  {
    const flagsHome = path.join(tmp, "flags-home");
    fsSync.mkdirSync(path.join(flagsHome, ".local", "bin"), { recursive: true });
    const OWNER_KEYS = {
      REPORT_VIEWER_PR_REVIEWS: "1",
      REPORT_VIEWER_WHATSAPP: "1",
      REPORT_VIEWER_WECHAT: "1",
      REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1",
      REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1",
      REPORT_VIEWER_NOTION_DESKTOP_OPEN: "1",
      REPORT_VIEWER_LINEAR_DESKTOP_OPEN: "1",
      REPORT_VIEWER_CLAUDE_ACCOUNTS: "1",
      REPORT_VIEWER_CLAUDE_USAGE: "1",
      REPORT_VIEWER_CURSOR_USAGE: "1",
      REPORT_VIEWER_CODEX_LIVE_USAGE: "1",
      REPORT_VIEWER_LEAK_KILL: "1",
      REPORT_VIEWER_SLEEP_INHIBITOR: "display",
      REPORT_VIEWER_TICKET_WORKTREES: "1",
      REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO: "1",
      REPORT_VIEWER_REQUESTS: "1",
    };
    const SEAMS = {
      REPORT_VIEWER_PR_REVIEWS_GH: path.join(tmp, "fake-gh"),
      REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: path.join(tmp, "fake-codex"),
      REPORT_VIEWER_CLAUDE_USAGE_URL: "http://127.0.0.1:9/usage",
      REPORT_VIEWER_CURSOR_USAGE_FIXTURE: path.join(tmp, "fx-cursor.json"),
    };
    const NAMES = [
      "LEAK_KILL_ENABLED", "SLEEP_INHIBITOR_MODE", "AGENT_RESUME_ASSUME_YOLO",
    ];
    const configUrl = pathToFileURL(modulePath("config")).href;
    const importConstants = (env, url = configUrl) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
      `import(${JSON.stringify(url)}).then((c) => process.stdout.write(JSON.stringify(Object.fromEntries(` +
        `${JSON.stringify(NAMES)}.map((name) => [name, c[name]])))));`,
    ], {
      encoding: "utf8",
      env: { HOME: flagsHome, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env },
    }));
    const live = { PORT: "3777", SCRIPTORIUM_TEST_ASSUME_CLONE: "1" };
    // A dev instance (a worktree's dev.sh pins the mode; a custom dir alone no
    // longer isolates, 2.11).
    const isolated = { PORT: "3777", SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_STATE_DIR: path.join(tmp, "flags-state") };
    // A custom dir AND port in this checkout (maybe a worktree): an explicit
    // MODE=primary makes it the primary.
    const elsewhere = { PORT: "4100", REPORT_VIEWER_STATE_DIR: path.join(tmp, "flags-state-4100") };
    // The bare-boot state dir these children resolve (phase 1 increment 1.4):
    // this checkout's .logs when it is a worktree or already holds state, else
    // (a fresh clone) the per-user default under the children's HOME.
    const stateDirOf = (url) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
      `import(${JSON.stringify(url)}).then((c) => process.stdout.write(JSON.stringify(` +
        `{ dir: c.DEFAULT_STATE_DIR, reason: c.STATE_DIR_REASON, repoRoot: c.REPO_ROOT, rootDir: c.ROOT_DIR })));`,
    ], {
      encoding: "utf8",
      env: { HOME: flagsHome, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...live },
    }));
    const bareDefault = stateDirOf(configUrl);
    check(
      "a bare boot's state dir: <checkout>/.logs (worktree or legacy state), or the per-user default under HOME (a fresh clone)",
      bareDefault.reason === "default"
        ? bareDefault.dir.startsWith(flagsHome + path.sep)
        : ["worktree", "legacy-state"].includes(bareDefault.reason) && bareDefault.dir === path.join(ROOT_DIR, ".logs"),
      JSON.stringify(bareDefault),
    );
    // REPO_ROOT (config/paths.js, phase 4 increment 4.1) is this checkout, and
    // ROOT_DIR its alias. A copied checkout holding legacy state resolves its own
    // root by the walk-up, and its default state dir is <REPO_ROOT>/.logs.
    check("REPO_ROOT is the checkout and ROOT_DIR its alias",
      bareDefault.repoRoot === ROOT_DIR && bareDefault.rootDir === ROOT_DIR, JSON.stringify(bareDefault));
    const legacyCheckout = path.join(fsSync.realpathSync(tmp), "legacy-checkout");
    fsSync.mkdirSync(path.join(legacyCheckout, ".logs"), { recursive: true });
    // config/secrets.js and api-token.js import atomic-json.js and state-files.js,
    // and api-token.js the lifecycle timers (5.26); config.js imports the
    // logger, which imports the redactor.
    fsSync.mkdirSync(path.join(legacyCheckout, "src/server/core"), { recursive: true });
    for (const file of ["package.json", "config.js", "capabilities.js", "api-token.js", "atomic-json.js", "state-files.js",
      "src/server/core/logger.js", "src/server/core/redact.js", "src/server/core/lifecycle.js"]) {
      fsSync.copyFileSync(path.join(ROOT_DIR, file), path.join(legacyCheckout, file));
    }
    fsSync.cpSync(path.join(ROOT_DIR, "config"), path.join(legacyCheckout, "config"), { recursive: true });
    fsSync.writeFileSync(path.join(legacyCheckout, "server.js"), "");
    fsSync.writeFileSync(path.join(legacyCheckout, ".logs", "workspaces.json"), "{}");
    const legacyUrl = pathToFileURL(path.join(legacyCheckout, "config.js")).href;
    const legacy = stateDirOf(legacyUrl);
    check(
      "a legacy-state checkout: DEFAULT_STATE_DIR === path.join(REPO_ROOT, \".logs\"), REPO_ROOT found by the walk-up",
      legacy.reason === "legacy-state" && legacy.repoRoot === legacyCheckout && legacy.rootDir === legacyCheckout &&
        legacy.dir === path.join(legacy.repoRoot, ".logs"),
      JSON.stringify(legacy),
    );
    const expect = (overrides) => ({
      LEAK_KILL_ENABLED: false, SLEEP_INHIBITOR_MODE: "off",
      AGENT_RESUME_ASSUME_YOLO: false,
      ...overrides,
    });
    const ALL_ON = {
      LEAK_KILL_ENABLED: true, SLEEP_INHIBITOR_MODE: "display",
      AGENT_RESUME_ASSUME_YOLO: true,
    };
    const same = (got, want) => NAMES.every((name) => got[name] === want[name]);
    const canonical = (env) =>
      Object.fromEntries(Object.entries(env).map(([key, value]) => [key.replace(/^REPORT_VIEWER_/, "SCRIPTORIUM_"), value]));
    const NO_SEAM_ISOLATED = {
      LEAK_KILL_ENABLED: true, AGENT_RESUME_ASSUME_YOLO: true,
    };
    for (const [label, env, want] of [
      ["the live arm with no flag (a stranger's npm start) has every default-off flag off", { ...live }, expect({})],
      ["the live arm with the owner's keys keeps every flag on",
        { ...live, ...OWNER_KEYS }, expect(ALL_ON)],
      ["the live arm with the owner's keys in the canonical SCRIPTORIUM_ spelling keeps every flag on",
        { ...live, ...canonical(OWNER_KEYS) }, expect(ALL_ON)],
      ["the isolated arm with the owner's keys and no seam turns on only the flags with no isolated requirement",
        { ...isolated, ...OWNER_KEYS }, expect(NO_SEAM_ISOLATED)],
      ["the isolated arm with the owner's keys and every seam: on except the sleep inhibitor",
        { ...isolated, ...OWNER_KEYS, ...SEAMS },
        expect({
          ...ALL_ON,
          SLEEP_INHIBITOR_MODE: "off",
        })],
      // The instance mode (phase 1 increment 1.3) decides the live arm at every
      // site, not the dir and port: SCRIPTORIUM_MODE=dev in a clone on the
      // default dir on :3777 is the isolated arm, and an explicit primary on a
      // custom dir and port is the live one. A site that still computed the
      // dir+port inline would fail one of these two.
      ["SCRIPTORIUM_MODE=dev on the live arm with the owner's keys is the isolated arm (no seam): every live-only flag off",
        { ...live, ...OWNER_KEYS, SCRIPTORIUM_MODE: "dev" }, expect(NO_SEAM_ISOLATED)],
      ["REPORT_VIEWER_MODE=primary on a custom dir and port with the owner's keys is the live arm: every flag on",
        { ...elsewhere, ...OWNER_KEYS, REPORT_VIEWER_MODE: "primary" }, expect(ALL_ON)],
    ]) {
      // An arm on the default state dir imports the legacy-state copy above (the
      // same config modules; its .logs is a fixture with no settings.json): since
      // 2.9b config.js reads the default dir's settings.json at load, and this
      // checkout's own may hold the owner's (the root's .logs) or a first run's.
      const onDefaultDir = !("REPORT_VIEWER_STATE_DIR" in env || "SCRIPTORIUM_STATE_DIR" in env);
      const got = importConstants(env, onDefaultDir ? legacyUrl : configUrl);
      check(`config.js exports: ${label}`, same(got, want), JSON.stringify(got));
    }

    // Through the loader (phase 2 increment 2.3b): a plist-style process value
    // keeps Phase 0's meaning, and MIRROR_DEMAND_HOLD_MS=0.0 is still off from
    // either layer (a whole-number grammar would have made it invalid, i.e. the
    // 5000 default).
    // `envNames` also reads those names off the child's process.env after the
    // import (as `processEnv`, null when unset): what the env files filled.
    const importNamed = (names, env, envNames = []) => JSON.parse(execFileSync(process.execPath, ["--input-type=module"], {
      input: `const c = await import(${JSON.stringify(configUrl)});\n` +
        `process.stdout.write(JSON.stringify({ ...Object.fromEntries(${JSON.stringify(names)}.map((name) => [name, c[name]])), ` +
        `...(${envNames.length > 0} ? { processEnv: Object.fromEntries(${JSON.stringify(envNames)}` +
        `.map((name) => [name, process.env[name] ?? null])) } : {}) }));\n`,
      encoding: "utf8",
      env: { HOME: flagsHome, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile, ...env },
    }));
    for (const [value, want] of [["display", "display"], ["1", "ac"], ["ac", "ac"], ["0", "off"], ["yes", "off"]]) {
      const got = importNamed(["SLEEP_INHIBITOR_MODE"], { ...live, REPORT_VIEWER_SLEEP_INHIBITOR: value });
      check(`a plist-style REPORT_VIEWER_SLEEP_INHIBITOR=${value} on the live arm is ${want} (Phase 0's table)`,
        got.SLEEP_INHIBITOR_MODE === want, JSON.stringify(got));
    }
    const holdFile = path.join(tmp, "mirror-hold-off.env");
    fsSync.writeFileSync(holdFile, "REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS=0.0\n");
    for (const [label, env] of [
      ["the process env", { ...live, REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS: "0.0" }],
      ["an env file", { ...live, REPORT_VIEWER_ENV_FILES: holdFile }],
    ]) {
      const got = importNamed(["MIRROR_DEMAND_HOLD_MS", "MIRROR_DEMAND_BOOT_HOLD_MS"], env);
      check(`MIRROR_DEMAND_HOLD_MS=0.0 from ${label} is still off (hold 0, boot hold 0)`,
        got.MIRROR_DEMAND_HOLD_MS === 0 && got.MIRROR_DEMAND_BOOT_HOLD_MS === 0, JSON.stringify(got));
    }
    // No env-file value reaches process.env (2.12), valid or invalid (an
    // invalid one: each reader falls back to its default, as the card says).
    const invalidFile = path.join(tmp, "invalid-line.env");
    fsSync.writeFileSync(invalidFile, "SCRIPTORIUM_FOOTER_ROWS=abc\nSCRIPTORIUM_TASKS=1\n");
    const filled = importNamed(["ENV_FILES_NAMED"], { ...live, REPORT_VIEWER_ENV_FILES: invalidFile },
      ["REPORT_VIEWER_TASKS", "REPORT_VIEWER_FOOTER_ROWS", "SCRIPTORIUM_TASKS", "SCRIPTORIUM_FOOTER_ROWS"]);
    check("no env-file fill (2.12): neither an invalid nor a valid env-file value reaches process.env, in either " +
      "spelling; ENV_FILES_NAMED when the env names the files",
      filled.processEnv?.REPORT_VIEWER_TASKS === null && filled.processEnv.REPORT_VIEWER_FOOTER_ROWS === null
        && filled.processEnv.SCRIPTORIUM_TASKS === null && filled.processEnv.SCRIPTORIUM_FOOTER_ROWS === null
        && filled.ENV_FILES_NAMED === true, JSON.stringify(filled));
  }

  // --- (e) the Cursor user-hooks opt-in (phase 0 increment 0.8) ---------------
  // cursor-hooks.js keeps its own rule (scripts load it without config.js), so
  // its table is pinned here beside the other default-off rules, `home` and
  // `exists` injected (no real stat): =1 AND an existing ~/.cursor (never
  // created), or on an isolated boot (STATE_DIR / BIN_DIR_OVERRIDE) =1 AND an
  // explicit _PATH whose parent exists; _PATH alone never turns it on.
  {
    const { cursorUserHooksEnabled, cursorUserHooksPath } = await import("../cursor-hooks.js");
    const home = "/Users/ada";
    const cursorDir = path.join(home, ".cursor");
    const explicitDir = "/tmp/fx-cursor";
    const explicit = { REPORT_VIEWER_CURSOR_HOOKS_PATH: path.join(explicitDir, "hooks.json") };
    const on = { REPORT_VIEWER_CURSOR_HOOKS: "1" };
    const stats = [];
    const existsOnly = (...dirs) => (file) => {
      stats.push(file);
      return dirs.includes(file);
    };
    const enabled = (env, exists) => cursorUserHooksEnabled(env, { home, exists });
    check(
      "cursorUserHooksPath: ~/.cursor/hooks.json by default; REPORT_VIEWER_CURSOR_HOOKS_PATH wins",
      cursorUserHooksPath({}, { home }) === path.join(cursorDir, "hooks.json") &&
        cursorUserHooksPath(explicit, { home }) === explicit.REPORT_VIEWER_CURSOR_HOOKS_PATH,
    );
    stats.length = 0;
    check(
      "cursorUserHooksEnabled: {} is off, and stats nothing",
      enabled({}, existsOnly(cursorDir)) === false && stats.length === 0,
    );
    check("cursorUserHooksEnabled: =1 with no ~/.cursor is off (never created)", enabled(on, existsOnly()) === false);
    check(
      "cursorUserHooksEnabled: =1 with ~/.cursor is on (the stat is the parent dir)",
      enabled(on, existsOnly(cursorDir)) === true && stats.at(-1) === cursorDir,
    );
    check(
      "cursorUserHooksEnabled: _PATH alone is off",
      enabled({ ...explicit }, existsOnly(cursorDir, explicitDir)) === false,
    );
    check(
      "cursorUserHooksEnabled: =1 + _PATH is on, into _PATH, when its parent exists (no ~/.cursor needed)",
      enabled({ ...on, ...explicit }, existsOnly(explicitDir)) === true,
    );
    check(
      "cursorUserHooksEnabled: =1 + _PATH whose parent is missing is off (~/.cursor does not stand in)",
      enabled({ ...on, ...explicit }, existsOnly(cursorDir)) === false,
    );
    stats.length = 0;
    check(
      "cursorUserHooksEnabled: =1 + STATE_DIR or BIN_DIR_OVERRIDE without _PATH is off, and stats nothing",
      enabled({ ...on, REPORT_VIEWER_STATE_DIR: "/tmp/rv-dev" }, existsOnly(cursorDir)) === false &&
        enabled({ ...on, REPORT_VIEWER_BIN_DIR_OVERRIDE: "/tmp/bin" }, existsOnly(cursorDir)) === false &&
        stats.length === 0,
    );
    check(
      "cursorUserHooksEnabled: =1 + STATE_DIR + _PATH is on (the probes' explicit target)",
      enabled({ ...on, ...explicit, REPORT_VIEWER_STATE_DIR: "/tmp/rv-dev" }, existsOnly(explicitDir)) === true,
    );
    check(
      "cursorUserHooksEnabled: =0 (any value but \"1\") is off, ~/.cursor or _PATH or not",
      ["0", "", "true", "yes", " 1"].every((v) =>
        enabled({ REPORT_VIEWER_CURSOR_HOOKS: v }, existsOnly(cursorDir)) === false &&
          enabled({ REPORT_VIEWER_CURSOR_HOOKS: v, ...explicit }, existsOnly(explicitDir)) === false),
    );
    // The default env (cursorHooksEnv, 2.12) keeps CURSOR_HOOKS as written
    // (readRawFlag), never the bool grammar's "1": a child imports the module
    // alone (the shell's text), or config.js first (an env file's line too).
    // When settings.json decides the row (2.9b: no env line), it is the setting
    // as ENV holds it ("1"); an env line over a setting keeps its raw rule.
    const hooksFile = path.join(tmp, "cursor-hooks-true.env");
    fsSync.writeFileSync(hooksFile, "SCRIPTORIUM_CURSOR_HOOKS=true\n");
    const hooksUrl = pathToFileURL(path.join(ROOT_DIR, "cursor-hooks.js")).href;
    const defaultView = (env, withConfig) => JSON.parse(execFileSync(process.execPath, ["--input-type=module"], {
      input: (withConfig ? `await import(${JSON.stringify(pathToFileURL(modulePath("config")).href)});\n` : "") +
        `const m = await import(${JSON.stringify(hooksUrl)});\n` +
        "const e = m.cursorHooksEnv();\n" +
        "process.stdout.write(JSON.stringify([e.REPORT_VIEWER_CURSOR_HOOKS ?? null, m.cursorUserHooksEnabled(e, { exists: () => true })]));\n",
      encoding: "utf8",
      env: { HOME: home, PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile, SCRIPTORIUM_MODE: "probe", ...env },
    }));
    const views = {
      shellTrue: defaultView({ SCRIPTORIUM_CURSOR_HOOKS: "true" }, false),
      shellPadded: defaultView({ REPORT_VIEWER_CURSOR_HOOKS: " 1" }, false),
      shellOne: defaultView({ SCRIPTORIUM_CURSOR_HOOKS: "1" }, false),
      fileTrue: defaultView({ REPORT_VIEWER_ENV_FILES: hooksFile, SCRIPTORIUM_STATE_DIR: path.join(tmp, "hooks-state") }, true),
    };
    const settingsState = path.join(tmp, "hooks-settings-state");
    fsSync.mkdirSync(settingsState, { recursive: true });
    fsSync.writeFileSync(path.join(settingsState, "settings.json"), JSON.stringify({
      version: 1, host: { cursorHooks: true }, migratedFrom: "first-run", onboarding: { completedAt: null },
    }));
    // An explicit hooks path passes the isolated-state wall, so "on" shows as true.
    const settingsEnv = { SCRIPTORIUM_STATE_DIR: settingsState, SCRIPTORIUM_CURSOR_HOOKS_PATH: path.join(tmp, "cursor-home", "hooks.json") };
    views.settingsOn = defaultView(settingsEnv, true);
    views.shellTrueOverSettings = defaultView({ ...settingsEnv, SCRIPTORIUM_CURSOR_HOOKS: "true" }, true);
    check(
      "cursorHooksEnv: CURSOR_HOOKS stays as written (shell or env file), so only \"1\" turns the merge on (2.12 keeps the raw rule); " +
        "settings.json's true is \"1\" when no env line decides (2.9b)",
      sameJson(views.shellTrue, ["true", false]) && sameJson(views.shellPadded, [" 1", false]) &&
        sameJson(views.shellOne, ["1", true]) && sameJson(views.fileTrue, ["true", false]) &&
        sameJson(views.settingsOn, ["1", true]) && sameJson(views.shellTrueOverSettings, ["true", false]),
      JSON.stringify(views),
    );
  }

  // --- (g) the launchers' isolation (structural since 2.11) ------------------
  // Isolation is the mode, not blanks: a dev or probe instance never reads an
  // env file's credential (the secret rows' fileModes) and its upstream guard
  // refuses a non-loopback target. So each launcher pins its mode, and none
  // hands a server a credential of its own.
  {
    const read = (rel) => fsSync.readFileSync(path.join(ROOT_DIR, rel), "utf8");
    const devSh = read("scripts/dev.sh");
    const probeLib = read("scripts/probe-lib.mjs");
    const requests = read("plugins/requests/server/requests.js");
    check("dev.sh pins SCRIPTORIUM_MODE=dev", /^\s*SCRIPTORIUM_MODE=dev\s*$/m.test(devSh));
    check("probe-lib's bootProbeServer pins SCRIPTORIUM_MODE: \"probe\"", /\bSCRIPTORIUM_MODE: "probe",/.test(probeLib));
    {
      // The requests plugin's boot-health server: probe, in the server-boot env.
      const at = requests.indexOf('{ purpose: "server-boot" }');
      const window = at < 0 ? "" : requests.slice(Math.max(0, at - 2000), at);
      check("the requests plugin's server-boot env pins SCRIPTORIUM_MODE: \"probe\"",
        /\bSCRIPTORIUM_MODE: "probe",/.test(window), at < 0 ? "no server-boot purpose" : "");
    }
    // A credential name set to anything but "" (or undefined/null in JS): a
    // shell `NAME=value`, a JS `NAME: value`.
    const setsCredential = (text, name, shell) => {
      const re = shell
        ? new RegExp(`(?:^|[\\s;'"(])${name}=(?!["']?(?:\\s|$|["']))`, "m")
        : new RegExp(`\\b${name}\\s*:\\s*(?!""|''|undefined\\b|null\\b)\\S`);
      return re.test(text);
    };
    const selfTest = setsCredential('  SLACK_APP_TOKEN: "xapp-fake",', "SLACK_APP_TOKEN", false) &&
      setsCredential("  SLACK_API_TOKEN=xoxp-fake", "SLACK_API_TOKEN", true) &&
      !setsCredential('  SLACK_APP_TOKEN: "",', "SLACK_APP_TOKEN", false) &&
      !setsCredential("  SLACK_APP_TOKEN: undefined,", "SLACK_APP_TOKEN", false) &&
      !setsCredential('  SLACK_API_TOKEN="" \\', "SLACK_API_TOKEN", true) &&
      !setsCredential("# SLACK_API_TOKEN / SLACK_APP_TOKEN or a Connect", "SLACK_API_TOKEN", true);
    check("launcher credential matcher: a value is caught; \"\", undefined, null and prose are not", selfTest);
    const launchers = ["scripts/dev.sh", "scripts/probe-lib.mjs", "plugins/requests/server/requests.js", "scripts/probe-fe-smoke.mjs"];
    const names = credentialSpellings(SCHEMA);
    const setters = launchers.flatMap((rel) => {
      const text = read(rel);
      return names.filter((name) => setsCredential(text, name, rel.endsWith(".sh"))).map((name) => `${rel}:${name}`);
    });
    check(`no launcher sets a credential name to a value (${launchers.length} launchers x ${names.length} names)`,
      names.length >= 10 && setters.length === 0, setters.join(", "));
  }

  // --- (h) the child-process env (phase 0 increment 0.4; 2.4a: config/child-env.js) ---
  // A terminal's env, env and layers passed explicitly (never this process's
  // rawEnv(), its env files or its terminal.passEnv).
  {
    const { childEnv, scrubNpmPath } = await import("../config/child-env.js");
    const { SCHEMA } = await import("../config/schema.js");
    const { credentialSpellings } = await import("../config/secrets.js");
    const CREDENTIALS = credentialSpellings(SCHEMA);
    const root = "/w/app";
    const npmPath = [
      "/w/app/node_modules/.bin",
      "/w/node_modules/.bin",
      "/node_modules/.bin",
      "/opt/node/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin",
      "/w/app/sub/node_modules/.bin",
      "/w/other/node_modules/.bin",
      "/usr/local/bin",
      "/usr/bin",
    ].join(":");
    const base = {
      HOME: "/home/ada",
      SHELL: "/bin/zsh",
      PATH: npmPath,
      PORT: "3777",
      REPORTS_DIR: "/home/ada/reports",
      REPORT_VIEWER_TASKS: "1",
      REPORT_VIEWER_REVIEWS_CODEX_BYPASS: "1",
      // rawEnv() keeps the launched spellings (2.12: no fold); childEnv strips both.
      SCRIPTORIUM_TASKS: "1",
      SCRIPTORIUM_STATE_DIR: "/home/ada/state",
      KEEP_ME: "kept",
      NODE_OPTIONS: "--max-old-space-size=4096",
      npm_config_prefix: "/opt/npm-prefix",
      npm_package_name: "report-viewer",
      INIT_CWD: "/w/app",
      NODE: "/opt/node/bin/node",
      COLOR: "1",
    };
    for (const key of CREDENTIALS) base[key] = `fake-${key.toLowerCase()}`;
    // The env-file layer: a name only it has (the launched env never holds an
    // env-file value since 2.4a; config.js installs this layer as written).
    const opts = { purpose: "terminal", fileEnv: { FROM_ENV_FILE: "x" }, settingsEnv: {}, passEnv: [], rootDir: root };
    const plain = childEnv({}, { ...opts, env: base });
    const npm = childEnv({}, { ...opts, env: { ...base, npm_lifecycle_event: "start" } });
    for (const [label, out] of [["no npm", plain], ["npm start", npm]]) {
      check(`childEnv terminal (${label}): no spelling of a schema credential row survives (${CREDENTIALS.length} names)`,
        CREDENTIALS.length >= 10 && CREDENTIALS.every((key) => !(key in out)),
        CREDENTIALS.filter((key) => key in out).join(","));
      check(`childEnv terminal (${label}): a name only the env-file layer has does not pass, nor PORT or REPORTS_DIR`,
        !("FROM_ENV_FILE" in out) && !("PORT" in out) && !("REPORTS_DIR" in out));
      check(`childEnv terminal (${label}): no inherited REPORT_VIEWER_*`,
        !Object.keys(out).some((key) => key.startsWith("REPORT_VIEWER_")));
      check(`childEnv terminal (${label}): no inherited SCRIPTORIUM_* either`,
        !Object.keys(out).some((key) => key.startsWith("SCRIPTORIUM_")));
      check(`childEnv terminal (${label}): the rest passes through`,
        out.HOME === "/home/ada" && out.SHELL === "/bin/zsh" && out.KEEP_ME === "kept" && out.NODE_OPTIONS === base.NODE_OPTIONS);
    }
    const listed = childEnv({}, { ...opts, env: base, passEnv: ["FROM_ENV_FILE"] });
    check("childEnv terminal: an env-file-only name passes once terminal.passEnv lists it",
      listed.FROM_ENV_FILE === "x" && !("PORT" in listed), JSON.stringify(listed.FROM_ENV_FILE));
    check("childEnv terminal (no npm): npm_*, INIT_CWD, NODE, COLOR and PATH untouched (not started by npm)",
      plain.npm_config_prefix === "/opt/npm-prefix" && plain.INIT_CWD === "/w/app" && plain.NODE === base.NODE &&
        plain.COLOR === "1" && plain.PATH === npmPath);
    check("childEnv terminal (npm start): every npm_* dropped (npm_lifecycle_event included)",
      !Object.keys(npm).some((key) => key.startsWith("npm_")), Object.keys(npm).join(","));
    check("childEnv terminal (npm start): INIT_CWD, NODE and COLOR dropped",
      !("INIT_CWD" in npm) && !("NODE" in npm) && !("COLOR" in npm));
    check("childEnv terminal (npm start): PATH loses npm's prepends, keeps the rest in order",
      npm.PATH === "/w/app/sub/node_modules/.bin:/w/other/node_modules/.bin:/usr/local/bin:/usr/bin", npm.PATH);
    const over = childEnv({ PORT: "4100", REPORT_VIEWER_SIGNAL_URL: "http://127.0.0.1:4100/x", LINEAR_API_KEY: "", PATH: "/only" },
      { ...opts, env: { ...base, npm_lifecycle_event: "start" } });
    check("childEnv: overrides win (PORT, a REPORT_VIEWER_* and a blanked secret come back, PATH as given)",
      over.PORT === "4100" && over.REPORT_VIEWER_SIGNAL_URL === "http://127.0.0.1:4100/x" && over.LINEAR_API_KEY === "" &&
        over.PATH === "/only");
    check("childEnv never mutates its input", base.PORT === "3777" && "LINEAR_API_KEY" in base && base.PATH === npmPath &&
      !("npm_lifecycle_event" in base));
    check("childEnv: an undefined value is dropped", !("GONE" in childEnv({}, { ...opts, env: { GONE: undefined } })));

    check("scrubNpmPath: off unless npm started the server", scrubNpmPath(npmPath, { npmLifecycle: false, rootDir: root }) === npmPath);
    check("scrubNpmPath: a trailing slash and empty entries are handled",
      scrubNpmPath("/w/app/node_modules/.bin/::/usr/bin", { npmLifecycle: true, rootDir: root }) === "/usr/bin");

    // 2.6b: Connect writes STATE_DIR/secrets.json; no Connect env file is left.
    const configExports = Object.keys(await import("../config.js"));
    const connectFileExports = ["ENV_LOCAL_FILE", "envLocalFilePath", "SLACK_ENV_FILE"].filter((name) => configExports.includes(name));
    check("config.js exports no Connect env file (ENV_LOCAL_FILE, envLocalFilePath, SLACK_ENV_FILE: 2.6b)",
      connectFileExports.length === 0, connectFileExports.join(" "));
    // 2.4a: config/child-env.js owns the child env; config.js keeps no second rule.
    const childEnvExports = ["childProcessEnv", "scrubNpmPath", "APP_SECRET_ENV_KEYS", "ENV_FILE_KEYS"]
      .filter((name) => configExports.includes(name));
    check("config.js exports none of phase 0's child-env names (childProcessEnv, scrubNpmPath, APP_SECRET_ENV_KEYS, ENV_FILE_KEYS: 2.4a)",
      childEnvExports.length === 0, childEnvExports.join(" "));
    // The Linear seam (2.6b) as server.js reads it, readRow after a real import:
    // a loopback URL resolves; any other value reads as nothing, from the shell
    // (whose raw value process.env still holds) or an env file alike.
    const linearSeamFile = path.join(tmp, "linear-seam.env");
    fsSync.writeFileSync(linearSeamFile, "SCRIPTORIUM_LINEAR_API_URL=https://api.linear.app/graphql\n");
    const readSeam = (env) => execFileSync(process.execPath, ["--input-type=module", "-e",
      `await import(${JSON.stringify(pathToFileURL(modulePath("config")).href)});` +
        `const { readRow } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT_DIR, "config/env.js")).href)});` +
        "process.stdout.write(String(readRow(\"linear.apiUrl\")));",
    ], {
      encoding: "utf8",
      env: { HOME: path.join(tmp, "seam-home"), PATH: process.env.PATH || "", REPORT_VIEWER_ENV_FILES: emptyEnvFile,
        REPORT_VIEWER_STATE_DIR: path.join(tmp, "seam-state"), ...env },
    });
    const seam = {
      loopback: readSeam({ SCRIPTORIUM_LINEAR_API_URL: "http://127.0.0.1:4567/graphql" }),
      shell: readSeam({ SCRIPTORIUM_LINEAR_API_URL: "https://api.linear.app/graphql" }),
      file: readSeam({ REPORT_VIEWER_ENV_FILES: linearSeamFile }),
    };
    check("the Linear seam: readRow(\"linear.apiUrl\") is a loopback URL as given, and nothing for a non-loopback shell or file value",
      seam.loopback === "http://127.0.0.1:4567/graphql" && seam.shell === "undefined" && seam.file === "undefined",
      JSON.stringify(seam));
  }

  // --- (j) the agent binaries (phase 0 increment 0.7a) -----------------------
  {
    const fx = path.join(tmp, "agents");
    const exe = (dir, names, mode = 0o755) => {
      fsSync.mkdirSync(dir, { recursive: true });
      for (const name of names) fsSync.writeFileSync(path.join(dir, name), "#!/bin/sh\nexit 0\n", { mode });
    };
    const home = path.join(fx, "home");
    const localBin = path.join(home, ".local", "bin"); // the Cursor installer's dir
    const onPath = path.join(fx, "on-path");
    const known = path.join(fx, "known");
    const foreign = path.join(fx, "foreign-viewer-bin"); // another instance's .viewer-bin
    const userBin = path.join(fx, "user-bin");
    const notGenerated = path.join(fx, "not-generated");
    exe(localBin, ["agent", "cursor-agent"]);
    exe(onPath, ["claude", "codex"]);
    exe(known, ["claude", "codex", "cursor-agent"]);
    exe(foreign, ["rv-signal-post", "codex", "claude", "agent", "cursor-agent"]);
    exe(userBin, ["agent", "cursor-agent"]);
    exe(notGenerated, ["codex"]);
    exe(notGenerated, ["rv-signal-post"], 0o644); // not executable: not a generated dir
    fsSync.mkdirSync(path.join(fx, "dir-not-file", "codex"), { recursive: true });
    // Only the fixture counts, so the real /opt/homebrew/bin etc. never leak in.
    const hermetic = (file) => file.startsWith(`${fx}${path.sep}`) && isExecutableFile(file);
    const codex = (opts) => resolveExecutable("codex", { envKeys: AGENT_BIN_ENV_KEYS.codex, isExecutable: hermetic, ...opts });
    const claude = (opts) => resolveExecutable("claude", { envKeys: AGENT_BIN_ENV_KEYS.claude, isExecutable: hermetic, ...opts });

    check("resolveExecutable: an env override wins, existing or not",
      codex({ env: { REPORT_VIEWER_REAL_CODEX: "/missing/codex" }, pathDirs: [onPath] }) === "/missing/codex");
    check("resolveExecutable: the _PATH aliases still work (codex, claude, agent)",
      codex({ env: { REPORT_VIEWER_CODEX_PATH: "/alias/codex" }, pathDirs: [onPath] }) === "/alias/codex" &&
        claude({ env: { REPORT_VIEWER_CLAUDE_PATH: "/alias/claude" }, pathDirs: [onPath] }) === "/alias/claude" &&
        resolveAgentBinaries({ REPORT_VIEWER_AGENT_PATH: "/alias/agent" },
          { liveInstance: false, home, pathValue: "", isExecutable: hermetic }).cursor === "/alias/agent");
    check("resolveExecutable: REPORT_VIEWER_CLAUDE_BIN is a claude alias, after REAL_CLAUDE and CLAUDE_PATH",
      claude({ env: { REPORT_VIEWER_CLAUDE_BIN: "/bin-alias/claude" }, pathDirs: [onPath] }) === "/bin-alias/claude" &&
        claude({ env: { REPORT_VIEWER_CLAUDE_BIN: "/c", REPORT_VIEWER_CLAUDE_PATH: "/b", REPORT_VIEWER_REAL_CLAUDE: "/a" } }) === "/a" &&
        claude({ env: { REPORT_VIEWER_CLAUDE_BIN: "/c", REPORT_VIEWER_CLAUDE_PATH: "/b" } }) === "/b");
    check("resolveExecutable: a bare-name override is scanned for, never returned bare (a foreign shim dir first is skipped)",
      codex({ env: { REPORT_VIEWER_CODEX_PATH: "codex" }, pathDirs: [foreign, onPath] }) === path.join(onPath, "codex") &&
        claude({ env: { REPORT_VIEWER_REAL_CLAUDE: "codex" }, pathDirs: [onPath] }) === path.join(onPath, "codex") &&
        codex({ env: { REPORT_VIEWER_REAL_CODEX: "codex" }, pathDirs: [foreign] }) === "");
    check("resolveExecutable: a relative-path override counts as unset",
      codex({ env: { REPORT_VIEWER_REAL_CODEX: "bin/codex" }, pathDirs: [onPath] }) === path.join(onPath, "codex") &&
        codex({ env: { REPORT_VIEWER_REAL_CODEX: "./codex" }, pathDirs: [onPath] }) === path.join(onPath, "codex"));
    check("resolveExecutable: an empty override counts as unset",
      codex({ env: { REPORT_VIEWER_REAL_CODEX: "", REPORT_VIEWER_CODEX_PATH: "" }, pathDirs: [onPath] }) === path.join(onPath, "codex"));
    check("resolveExecutable: a PATH hit wins over a known dir",
      claude({ pathDirs: [onPath], knownDirs: [known] }) === path.join(onPath, "claude"));
    check("resolveExecutable: a known dir answers when PATH has none",
      claude({ pathDirs: [userBin], knownDirs: [known] }) === path.join(known, "claude"));
    check("resolveExecutable: a foreign generated bin dir first on PATH is skipped",
      codex({ pathDirs: [foreign, onPath] }) === path.join(onPath, "codex"));
    check("resolveExecutable: a generated bin dir among the known dirs is skipped too",
      codex({ pathDirs: [], knownDirs: [foreign] }) === "");
    check("isGeneratedBinDir: needs an EXECUTABLE rv-signal-post",
      isGeneratedBinDir(foreign) && !isGeneratedBinDir(notGenerated) &&
        codex({ pathDirs: [notGenerated, onPath] }) === path.join(notGenerated, "codex"));
    check("resolveExecutable: a missing binary gives \"\"",
      codex({ pathDirs: [userBin], knownDirs: [] }) === "" && claude({}) === "");
    check("resolveExecutable: relative and empty PATH entries and a directory named like the binary are skipped",
      codex({ pathDirs: ["", ".", "on-path", path.join(fx, "dir-not-file")] }) === "");

    const agents = (env, opts) => resolveAgentBinaries(env, { home, isExecutable: hermetic, ...opts });
    check("Cursor: ~/.local/bin/agent wins over a cursor-agent earlier on PATH",
      agents({}, { liveInstance: false, pathValue: userBin }).cursor === path.join(localBin, "agent"));
    {
      fsSync.rmSync(path.join(localBin, "agent"));
      const viaPath = agents({}, { liveInstance: false, pathValue: userBin }).cursor;
      check("Cursor: an `agent` elsewhere on PATH is never the Cursor CLI (cursor-agent is)",
        viaPath === path.join(userBin, "cursor-agent"), viaPath);
      exe(localBin, ["agent"]);
    }
    check("Cursor: a foreign generated bin dir's cursor-agent is skipped",
      agents({ REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, { liveInstance: false, pathValue: foreign }).cursor === "");

    const isolatedNone = agents({ REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, { liveInstance: false, pathValue: "" });
    check("AGENT_SEARCH_DIRS=\"\" on an isolated instance removes the known dirs (all three \"\")",
      isolatedNone.claude === "" && isolatedNone.codex === "" && isolatedNone.cursor === "", JSON.stringify(isolatedNone));
    const isolatedSeam = agents({ REPORT_VIEWER_AGENT_SEARCH_DIRS: `${known}::${userBin}` }, { liveInstance: false, pathValue: "" });
    check("AGENT_SEARCH_DIRS on an isolated instance replaces the known dirs",
      isolatedSeam.claude === path.join(known, "claude") && isolatedSeam.cursor === path.join(known, "cursor-agent"),
      JSON.stringify(isolatedSeam));
    const liveSeam = agents({ REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, { liveInstance: true, pathValue: "" });
    check("AGENT_SEARCH_DIRS is ignored on the live arm (the known dirs still answer)",
      liveSeam.cursor === path.join(localBin, "agent"), JSON.stringify(liveSeam));
    const defaults = agentSearchDirs({}, false, "/home/ada");
    check("agentSearchDirs: the known dirs and TERMINAL_PATH's default prefix",
      JSON.stringify(defaults.knownDirs) ===
        JSON.stringify(["/opt/homebrew/bin", "/usr/local/bin", "/home/ada/.local/bin", "/home/ada/.claude/local"]) &&
        JSON.stringify(defaults.terminalPrefix) === JSON.stringify(["/opt/homebrew/bin", "/usr/local/bin"]));
    check("agentSearchDirs: the live arm ignores the seam; a truthy non-boolean is not live",
      JSON.stringify(agentSearchDirs({ REPORT_VIEWER_AGENT_SEARCH_DIRS: "/x" }, true, "/home/ada")) === JSON.stringify(defaults) &&
        JSON.stringify(agentSearchDirs({ REPORT_VIEWER_AGENT_SEARCH_DIRS: "/x:/y" }, "1", "/home/ada").terminalPrefix) === JSON.stringify(["/x", "/y"]));
    check("agentBinariesLogLine: paths, and `missing` for \"\"",
      agentBinariesLogLine({ claude: "/a/claude", codex: "", cursor: "/c d/agent" }) ===
        '[agents] claude=/a/claude codex=missing cursor="/c d/agent"');

    // The exports a real import computes (isolated state dir, seam "", REAL_* blank).
    const configUrl = pathToFileURL(modulePath("config")).href;
    const isoBin = path.join(fx, "iso-viewer-bin");
    const printed = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
      `import(${JSON.stringify(configUrl)}).then((c) => process.stdout.write(JSON.stringify({ claude: c.REAL_CLAUDE_PATH, ` +
        `codex: c.REAL_CODEX_PATH, cursor: c.REAL_AGENT_PATH, terminalPath: c.TERMINAL_PATH, agents: c.AGENT_BINARIES })));`,
    ], {
      encoding: "utf8",
      env: {
        HOME: home,
        PATH: [foreign, onPath, userBin].join(":"),
        REPORT_VIEWER_ENV_FILES: emptyEnvFile,
        REPORT_VIEWER_STATE_DIR: path.join(fx, "state"),
        REPORT_VIEWER_BIN_DIR_OVERRIDE: isoBin,
        REPORT_VIEWER_AGENT_SEARCH_DIRS: "",
        REPORT_VIEWER_REAL_CLAUDE: "", REPORT_VIEWER_CLAUDE_PATH: "", REPORT_VIEWER_CLAUDE_BIN: "",
        REPORT_VIEWER_REAL_CODEX: "", REPORT_VIEWER_CODEX_PATH: "",
        REPORT_VIEWER_REAL_AGENT: "", REPORT_VIEWER_AGENT_PATH: "",
      },
    }));
    check("config.js exports: REAL_* resolve past a foreign generated bin dir; the seam drops ~/.local/bin",
      printed.claude === path.join(onPath, "claude") && printed.codex === path.join(onPath, "codex") &&
        printed.cursor === path.join(userBin, "cursor-agent") &&
        JSON.stringify(printed.agents) === JSON.stringify({ claude: printed.claude, codex: printed.codex, cursor: printed.cursor }),
      JSON.stringify(printed));
    check("config.js exports: TERMINAL_PATH loses its hard-coded prefix under AGENT_SEARCH_DIRS=\"\"",
      printed.terminalPath === [isoBin, foreign, onPath, userBin].join(":"), printed.terminalPath);
  }

  // --- win32 (phase 3 increment 3.1): config.js refuses Windows in one line,
  // before the env files load. The preload makes this process report win32 and
  // writes a tripwire line to stderr if config.js reads its env file.
  {
    const configUrl = pathToFileURL(modulePath("config")).href;
    const tripwireEnvFile = path.join(tmp, "win32-tripwire.env");
    fsSync.writeFileSync(tripwireEnvFile, "# read means the exit came too late\n");
    const preload = `data:text/javascript,${encodeURIComponent([
      'import fs from "node:fs";',
      'Object.defineProperty(process, "platform", { value: "win32" });',
      "const read = fs.readFileSync;",
      'fs.readFileSync = (file, ...rest) => { if (String(file).endsWith("win32-tripwire.env")) process.stderr.write("env file read\\n"); return read(file, ...rest); };',
    ].join("\n"))}`;
    const run = spawnSync(process.execPath, [
      "--import", preload, "--input-type=module", "-e", `await import(${JSON.stringify(configUrl)}); console.log("loaded");`,
    ], {
      encoding: "utf8",
      env: { HOME: os.homedir(), PATH: process.env.PATH, REPORT_VIEWER_ENV_FILES: tripwireEnvFile, REPORT_VIEWER_STATE_DIR: path.join(tmp, "win32-state") },
    });
    check("win32: config.js exits 1 with the one line before anything loads",
      run.status === 1 && run.stderr === "scriptorium: Windows is not supported (use macOS, Linux or WSL2)\n" && run.stdout === "",
      JSON.stringify({ status: run.status, stderr: run.stderr, stdout: run.stdout }));
  }

  // --- (e) cursor-plugin isolation --------------------------------------------
  // REPORT_VIEWER_CURSOR_PLUGIN is a TERMINAL-runtime value the server exports into
  // every shell; config must NOT read it back as its own plugin dir, or a bare
  // `node server.js` / probe boot from a worktree (which inherits the live terminal
  // env) would write its paths into the shared live .viewer-bin/cursor-plugin/
  // hooks.json and break live Cursor stop-hooks. VIEWER_CURSOR_PLUGIN_DIR must
  // ALWAYS be <VIEWER_BIN_DIR>/cursor-plugin, even when the env var points elsewhere.
  {
    const isoBin = path.join(tmp, "iso-bin");
    const liveDecoy = path.join(tmp, "LIVE-shared-cursor-plugin");
    const configUrl = pathToFileURL(modulePath("config")).href;
    const printed = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import(${JSON.stringify(configUrl)}).then((c) => process.stdout.write(c.VIEWER_CURSOR_PLUGIN_DIR));`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          REPORT_VIEWER_ENV_FILES: emptyEnvFile,
          REPORT_VIEWER_BIN_DIR_OVERRIDE: isoBin,
          REPORT_VIEWER_CURSOR_PLUGIN: liveDecoy,
        },
      },
    ).trim();
    check(
      "VIEWER_CURSOR_PLUGIN_DIR ignores REPORT_VIEWER_CURSOR_PLUGIN (derives from bin dir)",
      printed === path.join(isoBin, "cursor-plugin"),
      printed,
    );
  }

  // --- (k) the SCRIPTORIUM_ alias layer (phase 1 increment 1.1) ---------------
  // SCRIPTORIUM_<X> is canonical and REPORT_VIEWER_<X> its alias; the loader
  // resolves each row (the canonical spelling first) and loadLocalEnvFiles maps
  // every env-file line to the internal (REPORT_VIEWER_) name; nothing is folded
  // into process.env (2.12). SECRET_A/SECRET_B stand in for
  // values that could be secrets: no error or warning may ever carry one.
  {
    const SECRET_A = "fx-canonical-value-7f3a";
    const SECRET_B = "fx-legacy-value-9c1d";
    const noValue = (text) => !String(text).includes(SECRET_A) && !String(text).includes(SECRET_B);
    const recorder = () => {
      const lines = [];
      return { lines, log: { warn: (...args) => lines.push(args.join(" ")) } };
    };
    const snapshot = (env) => JSON.stringify(Object.entries(env));
    const sameList = (got, want) => JSON.stringify(got) === JSON.stringify(want);
    const writeEnvFile = (name, lines) => {
      const file = path.join(tmp, name);
      fsSync.writeFileSync(file, `${lines.join("\n")}\n`);
      return file;
    };

    check(
      "ENV_ALIAS_ISOLATION_KEYS: the nine isolation keys, frozen (2.6b dropped SLACK_ENV_FILE; 2.11 swapped ALLOW_LIVE_SLACK for DEV_ALLOW_UPSTREAM and added TEST_ASSUME_CLONE)",
      JSON.stringify(ENV_ALIAS_ISOLATION_KEYS) === JSON.stringify([
        "STATE_DIR", "DEV_ALLOW_UPSTREAM", "LEAK_SWEEP", "WHATSAPP", "MODE",
        "WORKTREES_ROOT", "BIN_DIR_OVERRIDE", "ENV_FILES", "TEST_ASSUME_CLONE",
      ]) && Object.isFrozen(ENV_ALIAS_ISOLATION_KEYS),
      JSON.stringify(ENV_ALIAS_ISOLATION_KEYS),
    );

    // The loader's alias rules (2.12 deleted the fold): config.js resolves the
    // env as launched (PRE_ENV, RESOLVED) with resolveConfig, both spellings as set.
    {
      const env = { SCRIPTORIUM_TASKS: "1", KEEP: "k" };
      const resolved = resolvedEnv(env);
      check(
        "alias: a canonical name alone reaches ENV's internal key; the launched env is left as it was",
        resolved.REPORT_VIEWER_TASKS === "1" && !("SCRIPTORIUM_TASKS" in resolved) &&
          snapshot(env) === snapshot({ SCRIPTORIUM_TASKS: "1", KEEP: "k" }),
        JSON.stringify(resolved.REPORT_VIEWER_TASKS),
      );
    }
    {
      let error = null;
      let out = null;
      try {
        out = resolveConfig({ processEnv: { SCRIPTORIUM_STATE_DIR: SECRET_A, REPORT_VIEWER_STATE_DIR: SECRET_A }, schema: SCHEMA, mode: "dev" });
      } catch (e) {
        error = e;
      }
      check(
        "alias: equal spellings of an isolation key resolve silently (no conflict diagnostic)",
        !error && out.values["instance.stateDir"] === SECRET_A && !out.diagnostics.some((d) => d.code === "conflict"),
        error ? error.message : JSON.stringify(out.diagnostics.map((d) => d.code)),
      );
    }
    for (const suffix of ENV_ALIAS_ISOLATION_KEYS) {
      let error = null;
      try {
        resolveConfig({
          processEnv: {
            SCRIPTORIUM_TASKS: "1", [`SCRIPTORIUM_${suffix}`]: SECRET_A, [`REPORT_VIEWER_${suffix}`]: SECRET_B,
            REPORT_VIEWER_NOTIF: "0", SCRIPTORIUM_NOTIF: "1",
          },
          schema: SCHEMA, mode: "dev",
        });
      } catch (e) {
        error = e;
      }
      check(
        `alias: differing ${suffix} spellings throw, naming both keys and no value`,
        Boolean(error) && error.message.includes(`SCRIPTORIUM_${suffix}`) && error.message.includes(`REPORT_VIEWER_${suffix}`) &&
          noValue(error.message),
        error ? error.message : "did not throw",
      );
    }
    {
      // Two conflicts make ONE error naming both pairs.
      let error = null;
      try {
        resolveConfig({
          processEnv: {
            SCRIPTORIUM_STATE_DIR: SECRET_A, REPORT_VIEWER_STATE_DIR: SECRET_B,
            SCRIPTORIUM_LEAK_SWEEP: "1", REPORT_VIEWER_LEAK_SWEEP: SECRET_B,
          },
          schema: SCHEMA, mode: "dev",
        });
      } catch (e) {
        error = e;
      }
      check(
        "alias: one error names every conflicting isolation pair",
        Boolean(error) && ["SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_STATE_DIR", "SCRIPTORIUM_LEAK_SWEEP", "REPORT_VIEWER_LEAK_SWEEP"]
          .every((name) => error.message.includes(name)) && noValue(error.message),
        error ? error.message : "did not throw",
      );
    }
    {
      const bin = SCHEMA.find((row) => row.key === "notifications.os.bin");
      const legacyBin = bin.aliases.find((name) => name.startsWith("REPORT_VIEWER_"));
      const out = resolveConfig({
        processEnv: { REPORT_VIEWER_TASKS: "0", SCRIPTORIUM_TASKS: "1", [legacyBin]: SECRET_B, [bin.env]: SECRET_A },
        schema: SCHEMA, mode: "dev",
      });
      const conflicts = out.diagnostics.filter((d) => d.code === "conflict");
      check(
        "alias: a differing non-isolation key takes the canonical value",
        out.values["features.tasks"] === true && out.values["notifications.os.bin"] === SECRET_A,
        JSON.stringify(out.values["features.tasks"]),
      );
      check(
        "alias: each overridden pair is one conflict diagnostic naming the losing spelling, and no value",
        conflicts.length === 2 && sameList(conflicts.map((d) => d.env).sort(), [legacyBin, "REPORT_VIEWER_TASKS"].sort()) &&
          noValue(JSON.stringify(out.diagnostics)),
        JSON.stringify(conflicts),
      );
    }

    // launchedText (config.js's reads of the env as launched, the MODE snapshot) --
    check(
      "launchedText: the canonical spelling, else the legacy one, else undefined",
      launchedText({ SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_MODE: "primary" }, "MODE") === "dev" &&
        launchedText({ REPORT_VIEWER_MODE: "primary" }, "MODE") === "primary" &&
        launchedText({ SCRIPTORIUM_MODE: "", REPORT_VIEWER_MODE: "primary" }, "MODE") === "" &&
        launchedText({}, "MODE") === undefined,
    );

    // loadLocalEnvFiles: the precedence matrix ----------------------------------
    const legacy = "REPORT_VIEWER_PROBE_ALIAS_KNOB";
    const canonical = "SCRIPTORIUM_PROBE_ALIAS_KNOB";
    const fileLegacy = writeEnvFile("alias-legacy.env", [`${legacy}=from-file-legacy`]);
    const fileCanonical = writeEnvFile("alias-canonical.env", [`${canonical}=from-file-canonical`]);
    for (const [shellLabel, shell] of [
      ["no shell value", {}],
      ["shell legacy", { [legacy]: "from-shell" }],
      ["shell canonical", { [canonical]: "from-shell" }],
      ['shell legacy ""', { [legacy]: "" }],
      ['shell canonical ""', { [canonical]: "" }],
    ]) {
      for (const [fileLabel, file, fileValue] of [
        ["file legacy", fileLegacy, "from-file-legacy"],
        ["file canonical", fileCanonical, "from-file-canonical"],
      ]) {
        const shellValue = Object.values(shell)[0];
        const fills = shellValue === undefined;
        const filledWant = JSON.stringify(fills ? [legacy] : []);
        // The env as launched (no fold since 2.12): either shell spelling
        // shadows either file spelling.
        const raw = { ...shell };
        const rawFilled = loadLocalEnvFiles([file], raw, recorder().log);
        check(
          `env precedence: ${shellLabel} x ${fileLabel} -> ${fills ? "the file fills the internal key" : "the shell wins"}`,
          JSON.stringify([...rawFilled]) === filledWant &&
            (fills ? raw[legacy] === fileValue && !(canonical in raw) : snapshot(raw) === snapshot(shell)),
          JSON.stringify(raw),
        );
      }
    }
    {
      const legacyFirst = {};
      loadLocalEnvFiles([fileLegacy, fileCanonical], legacyFirst, recorder().log);
      const canonicalFirst = {};
      loadLocalEnvFiles([fileCanonical, fileLegacy], canonicalFirst, recorder().log);
      check(
        "env precedence: the first file still fills first, whichever spelling either uses",
        legacyFirst[legacy] === "from-file-legacy" && canonicalFirst[legacy] === "from-file-canonical" &&
          !(canonical in legacyFirst) && !(canonical in canonicalFirst),
      );
    }

    // loadLocalEnvFiles: one file that sets both spellings ----------------------
    {
      const { lines, log } = recorder();
      const env = {};
      const filled = loadLocalEnvFiles([writeEnvFile("alias-both-equal.env", [`${legacy}=same`, `${canonical}=same`])], env, log);
      check(
        "one file, both spellings equal: filled once under the internal name, no warning",
        env[legacy] === "same" && !(canonical in env) && JSON.stringify([...filled]) === JSON.stringify([legacy]) && lines.length === 0,
      );
    }
    for (const [label, order] of [
      // The first line of one spelling still wins (`later` is ignored).
      ["legacy line first", [`${legacy}=${SECRET_B}`, `${canonical}=${SECRET_A}`, `${canonical}=later`]],
      ["canonical line first", [`${canonical}=${SECRET_A}`, `${legacy}=${SECRET_B}`]],
    ]) {
      const { lines, log } = recorder();
      const env = {};
      const filled = loadLocalEnvFiles([writeEnvFile("alias-both-differ.env", [...order, "REPORT_VIEWER_PROBE_ALIAS_OTHER=x"])], env, log);
      check(
        `one file, both spellings differ (${label}): the canonical line wins, the rest of the file still fills`,
        env[legacy] === SECRET_A && env.REPORT_VIEWER_PROBE_ALIAS_OTHER === "x" && !(canonical in env) &&
          JSON.stringify([...filled].sort()) === JSON.stringify([legacy, "REPORT_VIEWER_PROBE_ALIAS_OTHER"].sort()),
      );
      check(
        `one file, both spellings differ (${label}): one warning naming the file and both keys, no value`,
        lines.length === 1 && lines[0].includes("alias-both-differ.env") && lines[0].includes(legacy) &&
          lines[0].includes(canonical) && noValue(lines[0]),
        lines.join(" | "),
      );
    }
    {
      // An isolation key: the whole file is refused before any of its lines fills.
      const file = writeEnvFile("alias-both-isolation.env", [
        "REPORT_VIEWER_PROBE_ALIAS_OTHER=x",
        `SCRIPTORIUM_STATE_DIR=${SECRET_A}`,
        `REPORT_VIEWER_STATE_DIR=${SECRET_B}`,
      ]);
      const env = { KEEP: "k" };
      const before = snapshot(env);
      let error = null;
      try {
        loadLocalEnvFiles([file], env, recorder().log);
      } catch (e) {
        error = e;
      }
      check(
        "one file, differing spellings of an isolation key: throws naming the file and both keys (no value), nothing filled",
        Boolean(error) && error.message.includes("alias-both-isolation.env") && error.message.includes("SCRIPTORIUM_STATE_DIR") &&
          error.message.includes("REPORT_VIEWER_STATE_DIR") && noValue(error.message) && snapshot(env) === before,
        error ? error.message : "did not throw",
      );
    }
    {
      const env = { [canonical]: "from-shell" };
      const filled = loadLocalEnvFiles([writeEnvFile("alias-both-shell.env", [`${legacy}=a`, `${canonical}=b`])], env, recorder().log);
      check("one file, both spellings: a shell value (either spelling) still wins", env[canonical] === "from-shell" && !(legacy in env) && filled.size === 0);
    }

    // No server module (source-globs.mjs) reads the canonical prefix raw: the
    // env a module reads (ENV, envWithRows) holds each row under its internal
    // name only, so such a read misses a legacy spelling (and process.env is
    // lint-banned since 2.12). New code reads through readRow.
    // Covers process.env AND the injected `env` parameter most modules read
    // through (`f(env = process.env)`), dot, bracket and optional-chain forms,
    // and destructuring out of either.
    {
      const CANONICAL_READ_RE = /\benv(?:\?\.|\.)SCRIPTORIUM_[A-Z0-9]|\benv(?:\?\.)?\[\s*["'`]SCRIPTORIUM_[A-Z0-9]/;
      const CANONICAL_DESTRUCTURE_RE = /\{[^}]*\bSCRIPTORIUM_[A-Z0-9][^}]*\}\s*=\s*(?:process\.)?env\b/;
      const readsCanonical = (text) => CANONICAL_READ_RE.test(text) || CANONICAL_DESTRUCTURE_RE.test(text);
      const positives = [
        "process.env.SCRIPTORIUM_TASKS",
        'process.env["SCRIPTORIUM_TASKS"]',
        "process.env['SCRIPTORIUM_TASKS']",
        "process.env[ `SCRIPTORIUM_X` ]",
        "process.env?.SCRIPTORIUM_FOO",
        'env?.["SCRIPTORIUM_FOO"]',
        "export function f(env = process.env) { return env.SCRIPTORIUM_FOO; }",
        "const value = options.env.SCRIPTORIUM_FOO;",
        "const { SCRIPTORIUM_FOO } = process.env;",
        "const {\n  PORT,\n  SCRIPTORIUM_FOO: foo = \"\",\n} = env;",
      ];
      const negatives = [
        "process.env.REPORT_VIEWER_TASKS",
        'readRow("features.tasks")',
        "// SCRIPTORIUM_TASKS is the canonical spelling",
        "env[CANONICAL_ENV_PREFIX + suffix]",
        'const CANONICAL_ENV_PREFIX = "SCRIPTORIUM_";',
        "childEnv.SCRIPTORIUM_FOO = '1';",
        "const { REPORT_VIEWER_FOO } = process.env;",
      ];
      check(
        "static-check fixture: every raw canonical read form is caught (process.env or an injected env; dot, bracket, ?., destructuring), nothing else",
        positives.every(readsCanonical) && !negatives.some(readsCanonical),
        [...positives.filter((text) => !readsCanonical(text)).map((t) => `missed: ${t}`),
          ...negatives.filter(readsCanonical).map((t) => `flagged: ${t}`)].join(" | "),
      );
      const scanned = listFiles(SERVER_GLOBS, { cwd: ROOT_DIR });
      const offenders = scanned.filter((file) => readsCanonical(fsSync.readFileSync(path.join(ROOT_DIR, file), "utf8")));
      check(`no server module reads a SCRIPTORIUM_ name from process.env or an env param (read through readRow; ${scanned.length} scanned)`,
        offenders.length === 0 && scanned.includes("config.js"), offenders.join(", "));
    }

    // A real import: the loader resolves the canonical names before ENV_FILES
    // and every module-eval read, and a conflict fails the import (fail closed).
    {
      const configUrl = pathToFileURL(modulePath("config")).href;
      const aliasWorkspaces = path.join(tmp, "alias-workspaces");
      const importEnvFile = writeEnvFile("alias-import.env", [
        `SCRIPTORIUM_WORKSPACES_DIR=${aliasWorkspaces}`,
        "SCRIPTORIUM_PROBE_ALIAS_OTHER=from-file",
      ]);
      const base = { HOME: os.homedir(), PATH: process.env.PATH || "" };
      const envUrl = pathToFileURL(path.join(ROOT_DIR, "config/env.js")).href;
      // On stdin, never a long argv element.
      const printed = JSON.parse(execFileSync(process.execPath, ["--input-type=module"], {
        input: ENV_FILL_BEFORE +
          `const c = await import(${JSON.stringify(configUrl)});\n` +
          `const { readRowText } = await import(${JSON.stringify(envUrl)});\n` +
          `process.stdout.write(JSON.stringify({ stateDir: c.STATE_DIR, ` +
          `envFiles: c.ENV_FILES, workspacesRoot: c.WORKSPACES_ROOT, fileRoots: c.FILE_ROOTS, reportsRoot: c.REPORTS_ROOT, ` +
          `filled: ${ENV_FILL_EXPR}, ` +
          `fileValues: [process.env.REPORT_VIEWER_PROBE_ALIAS_OTHER, process.env.REPORT_VIEWER_WORKSPACES_DIR], ` +
          `tasks: readRowText("features.tasks"), canonical: Object.keys(process.env).filter((k) => k.startsWith("SCRIPTORIUM_")).sort() }));\n`,
        encoding: "utf8",
        env: {
          ...base,
          SCRIPTORIUM_ENV_FILES: importEnvFile,
          SCRIPTORIUM_STATE_DIR: path.join(tmp, "alias-state"),
          SCRIPTORIUM_TASKS: "1",
        },
      }));
      check(
        "real import: canonical ENV_FILES/STATE_DIR/TASKS from the shell and a canonical file line reach the exports",
        JSON.stringify(printed.envFiles) === JSON.stringify([importEnvFile]) && printed.stateDir === path.resolve(tmp, "alias-state") &&
          printed.workspacesRoot === path.resolve(aliasWorkspaces) && printed.tasks === "1",
        JSON.stringify(printed),
      );
      check(
        "real import: the default FILE_ROOTS include WORKSPACES_ROOT; no REPORTS_DIR is no reports root (the report-watcher plugin's guard)",
        printed.fileRoots.includes(path.resolve(aliasWorkspaces)) && printed.reportsRoot === null,
        JSON.stringify({ fileRoots: printed.fileRoots, reportsRoot: printed.reportsRoot }),
      );
      check(
        "real import: process.env keeps the launched SCRIPTORIUM_ names as launched (no fold), and the env file's lines fill nothing (2.12)",
        sameList(printed.canonical, ["SCRIPTORIUM_ENV_FILES", "SCRIPTORIUM_STATE_DIR", "SCRIPTORIUM_TASKS"]) &&
          sameList(printed.filled, []) && sameList(printed.fileValues, [null, null]),
        JSON.stringify(printed),
      );
      let failed = null;
      try {
        execFileSync(process.execPath, ["--input-type=module", "-e",
          `import(${JSON.stringify(configUrl)}).then(() => process.stdout.write("loaded"));`,
        ], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...base,
            REPORT_VIEWER_ENV_FILES: emptyEnvFile,
            SCRIPTORIUM_STATE_DIR: path.join(tmp, SECRET_A),
            REPORT_VIEWER_STATE_DIR: path.join(tmp, SECRET_B),
          },
        });
      } catch (error) {
        failed = error;
      }
      const stderr = String(failed?.stderr || "");
      check(
        "real import: differing STATE_DIR spellings fail the import, naming both keys and no value",
        Boolean(failed) && failed.status !== 0 && !String(failed.stdout).includes("loaded") &&
          stderr.includes("SCRIPTORIUM_STATE_DIR") && stderr.includes("REPORT_VIEWER_STATE_DIR") && noValue(stderr),
        failed ? stderr.split("\n").find((line) => line.includes("conflicting")) || "" : "imported",
      );
    }

    // e2e: a canonical name in a probe server's env reaches server.js's
    // module-eval read. The env file is named with the legacy spelling (as in
    // (b)) so the checkout's real .env.local is never read: TASKS is then on
    // only if the loader resolved the canonical spelling (the real import above
    // covers a canonical ENV_FILES).
    // The harness sets neither knob in either spelling, so nothing collides. This
    // probe's own shell may carry legacy copies (a terminal started before phase
    // 0's 0.4 inherits the live server's flags), which would mask a canonical
    // spelling the loader missed, so they leave process.env for this boot only.
    {
      const aliasWorkspaces = path.join(tmp, "alias-e2e-workspaces");
      const e2eAliasFile = writeEnvFile("alias-e2e.env", [`SCRIPTORIUM_WORKSPACES_DIR=${aliasWorkspaces}`]);
      const masked = ["REPORT_VIEWER_TASKS", "REPORT_VIEWER_WORKSPACES_DIR"];
      const inherited = Object.fromEntries(masked.filter((key) => key in process.env).map((key) => [key, process.env[key]]));
      for (const key of masked) delete process.env[key];
      let aliasHarness;
      try {
        aliasHarness = await bootProbeServer({
          env: { REPORT_VIEWER_ENV_FILES: e2eAliasFile, SCRIPTORIUM_TASKS: "1", SCRIPTORIUM_DAY_START_HOUR: "7" },
        });
      } finally {
        Object.assign(process.env, inherited);
      }
      try {
        const config = await (await fetch(`http://127.0.0.1:${aliasHarness.port}/api/config`)).json();
        check(
          "e2e: a canonical SCRIPTORIUM_TASKS in the env reaches server.js's module-eval read (tasks:true)",
          config.tasks === true && config.features?.tasks === true,
          JSON.stringify(config.tasks),
        );
        check("e2e: a canonical SCRIPTORIUM_DAY_START_HOUR=7 reaches /api/config.dayStartHour (1.7)", config.dayStartHour === 7,
          JSON.stringify(config.dayStartHour));
        check(
          "e2e: the env file's canonical SCRIPTORIUM_WORKSPACES_DIR line sets workspacesRoot",
          config.features?.workspacesRoot === path.resolve(aliasWorkspaces),
          String(config.features?.workspacesRoot),
        );
        const featureLine = aliasHarness.logs().split("\n").find((line) => line.startsWith("[features] ")) || "";
        check(
          "e2e: the [features] reasons see the canonical keys resolved (tasks=on(env=1), workspacesRoot from env)",
          featureLine.includes(" tasks=on(env=1) ") && featureLine.includes(`workspacesRoot=${path.resolve(aliasWorkspaces)}(env)`),
          featureLine.slice(0, 400),
        );
      } finally {
        await aliasHarness.shutdown();
      }
    }
  }

  // --- (l) boots: the structural mode and the upstream guard (2.11) ----------
  // Each server's env is built from scratch (a fixture HOME, an empty env file
  // unless the boot names its own, the leak sweep off, request worktrees under
  // its state dir) so a primary boot reads nothing of the owner's and reaches
  // nothing real: no credential but the boot's own, no upstream but .invalid.
  {
    const bootsHome = path.join(tmp, "boots-home");
    fsSync.mkdirSync(bootsHome, { recursive: true });
    const inWorktree = fsSync.statSync(path.join(ROOT_DIR, ".git"), { throwIfNoEntry: false })?.isFile() === true;
    const boot = async (name, env, { secrets, settings } = {}) => {
      const stateDir = path.join(tmp, `boot-${name}`);
      const port = await freePort();
      const child = spawnProbeServer({
        dir: tmp,
        secrets,
        settings,
        env: {
          HOME: bootsHome, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: process.env.TMPDIR || os.tmpdir(),
          PORT: String(port), SCRIPTORIUM_STATE_DIR: stateDir, SCRIPTORIUM_WORKTREES_ROOT: path.join(stateDir, "worktrees"),
          SCRIPTORIUM_ENV_FILES: emptyEnvFile, SCRIPTORIUM_LEAK_SWEEP: "0", SCRIPTORIUM_MODE: "",
          ...env,
        },
      });
      const output = [];
      child.stdout.on("data", (data) => output.push(String(data)));
      child.stderr.on("data", (data) => output.push(String(data)));
      try {
        await waitForProbeServer(child, { timeoutMs: 30000 });
        const get = async (route) => (await fetch(`http://127.0.0.1:${port}${route}`, { headers: stateTokenHeaders(stateDir) })).json();
        const status = await get("/api/settings/status");
        const messages = env.SCRIPTORIUM_MODE === "probe" ? await get("/api/slack/messages/status").catch(() => null) : null;
        return { status, messages, log: output.join("") };
      } finally {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await Promise.race([exited, sleep(8000)]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        spawnSync("pkill", ["-f", stateDir], { stdio: "ignore" });
      }
    };
    const source = (status, id) => status?.integrations?.find((entry) => entry.id === id)?.credentialSource;
    const diag = (status, code, key) => (status?.diagnostics || []).find((d) => d.code === code && d.key === key);

    // 1. Unset in a clone (SCRIPTORIUM_TEST_ASSUME_CLONE=1): the primary, on a
    // custom port and a fresh dir: no port or dir arm.
    {
      const { status } = await boot("clone", { SCRIPTORIUM_TEST_ASSUME_CLONE: "1" }, { settings: null });
      check("boot 1: MODE unset in a clone on a custom port and fresh dir is primary/inferred, first run",
        status.instance?.mode === "primary" && status.instance?.source === "inferred" &&
          status.instance?.reason === "SCRIPTORIUM_MODE unset, not a linked git worktree" && status.settings?.firstRun === true,
        JSON.stringify({ instance: status.instance, settings: status.settings }));
    }
    // 2. The same without the test row: this checkout decides (probes run in
    // linked worktrees: dev).
    {
      const { status } = await boot("worktree", {});
      const want = inWorktree
        ? { mode: "dev", reason: "SCRIPTORIUM_MODE unset, a linked git worktree" }
        : { mode: "primary", reason: "SCRIPTORIUM_MODE unset, not a linked git worktree" };
      check(`boot 2: MODE unset in this checkout (${inWorktree ? "a linked worktree" : "a clone"}) is ${want.mode}/inferred`,
        status.instance?.mode === want.mode && status.instance?.source === "inferred" && status.instance?.reason === want.reason,
        JSON.stringify(status.instance));
    }
    // 3. A dev instance never reads an env file's credential or integration
    // line: the credential reads none (file-forbidden, warned), the integration
    // line is only info.
    {
      const devFile = path.join(tmp, "boot-dev.env");
      fsSync.writeFileSync(devFile, "SLACK_API_TOKEN=xoxp-fixture-not-real\nSCRIPTORIUM_WHATSAPP=1\n");
      const { status, log } = await boot("dev-file", { SCRIPTORIUM_MODE: "dev", SCRIPTORIUM_ENV_FILES: devFile });
      const credential = diag(status, "file-forbidden", "slack.userToken");
      const integration = diag(status, "file-forbidden", "integrations.whatsapp.enabled");
      check("boot 3: dev with an env file's SLACK_API_TOKEN: credential source none, a file-forbidden diagnostic",
        status.instance?.mode === "dev" && source(status, "slack") === "none" && Boolean(credential),
        JSON.stringify({ source: source(status, "slack"), credential }));
      check("boot 3: the env file's integration line is file-forbidden at info, named in its own [config] line",
        integration?.level === "info" && log.includes("[config] info file-forbidden 1 integration lines in the env files are not used"),
        JSON.stringify(integration));
      check("boot 3: no log line carries the fixture token", !log.includes("xoxp-fixture-not-real"));
    }
    // 4. A process credential with a non-loopback base: suppressed on dev, and
    // the warning names the fix; with DEV_ALLOW_UPSTREAM=1 it is the process's.
    // The base is .invalid: nothing resolves, nothing real is reached.
    {
      const env = { SCRIPTORIUM_MODE: "dev", SLACK_API_TOKEN: "xoxp-fixture-not-real", SCRIPTORIUM_SLACK_API_BASE: "https://slack.example.invalid/api" };
      const refused = await boot("dev-refused", env);
      check("boot 4: dev with a process SLACK_API_TOKEN and a non-loopback base: suppressed, warned (upstream-refused)",
        source(refused.status, "slack") === "suppressed" &&
          refused.log.includes("Slack Web API disabled for isolated state (this instance is dev: SCRIPTORIUM_MODE=dev). ") &&
          refused.log.includes("SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1"),
        JSON.stringify({ source: source(refused.status, "slack") }));
      const allowed = await boot("dev-allowed", { ...env, SCRIPTORIUM_DEV_ALLOW_UPSTREAM: "1" });
      check("boot 4: the same with SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1: the process's credential, no refusal",
        source(allowed.status, "slack") === "process" && !allowed.log.includes("disabled for isolated state"),
        JSON.stringify({ source: source(allowed.status, "slack") }));
      check("boot 4: no log line carries the fixture token",
        !refused.log.includes("xoxp-fixture-not-real") && !allowed.log.includes("xoxp-fixture-not-real"));
    }
    // 5. A probe's stored relay pair with a non-loopback URL: refused (the
    // relay never becomes the transport), and the warning names no opt-in.
    {
      const { messages, log } = await boot("probe-relay", { SCRIPTORIUM_MODE: "probe" }, {
        secrets: { "slack.relayUrl": "wss://relay.example.invalid/relay/connect", "slack.relayToken": "fixture-relay-token" },
      });
      check("boot 5: probe with a stored relay pair and a non-loopback URL: refused, never the transport",
        log.includes("Slack events relay disabled for isolated state (this instance is probe: SCRIPTORIUM_MODE=probe). " +
          "A probe instance only reaches loopback fakes.") && messages?.socketDelivery?.transport !== "relay",
        JSON.stringify({ transport: messages?.socketDelivery?.transport ?? null }));
    }
  }

  fsSync.rmSync(tmp, { recursive: true, force: true });
  finish("config-env");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
