// @ts-check
// The typed config schema (phase 2 increment 2.3a): one row per env name the app
// reads, writes to a child, or no longer reads. config/load.js resolves it, for
// config.js at boot (2.3b) and for scripts/config-gen.mjs. Import-free: plain
// data plus the few parse functions a row needs.
//
// A row:
//   key        dotted; for a settings row also its settings.json path (terminal.webgl)
//   env        the canonical spelling: SCRIPTORIUM_X, or an unprefixed name kept as is
//   aliases    older spellings still read (REPORT_VIEWER_X first). The loader also
//              takes each prefixed name in its other prefix (SCRIPTORIUM_ <-> REPORT_VIEWER_).
//   type       bool | int | ms | bytes | pct | string | path | url | enum | list | secret
//   values     an enum's values; separator: a list's (":" unless given)
//   default    the value when unset (absent: unset, or derived by the consumer, as doc says)
//   min, max   clamps, with a `clamped` warning
//   zeroMeans  a numeric row's 0: "default" (today's `Number(x) || d`), "value", "unbounded"
//   emptyMeans a set-but-empty value: the default (absent); "value": the type's own empty
//              value ("", [] or 0), where "" means "none" or 0 today; "unset": skipped
//              like an unset spelling (the agent binary overrides)
//   parse      a custom raw -> value function (undefined = invalid) for the few rows
//              the standard grammar cannot express; it owns the range (no min/max),
//              after zeroMeans "default"
//   scope      user | integration | tuning | internal | test
//   sources    where a value may come from: process (the shell or the plist), file (an
//              env file), settings (settings.json). A shell-env-only row omits file.
//   fileModes  the instance modes in which the file layer counts (absent: every mode);
//              a secret row's refused file line is an info diagnostic, not a warning
//   restartRequired  false: a settings.json change applies at once (the credential-
//              backed integrations' enabled rows, 2.9b); absent: after a restart
//   isolation  a key that walls an isolated instance off the live one: two spellings
//              that differ throw (phase 1 1.1)
//   external   owned by the OS or another tool (CODEX_HOME, LANG): never stripped from
//              a child (2.4a) unless also secret
//   secret     a credential: "" suppresses it; never logged
//   wire       output only: a name the server exports to shells and agent helpers;
//              one spelling, never read by the loader
//   exportAs   an input row whose resolved value is exported to children under this
//              wire name (the agent binaries)
//   passTo     the child purposes (config/child-env.js) that get this row's value even
//              when only an env file set it: the base env, then the file layer
//   removed    a name no longer read: setting one prints this reason
//   settingsCreate  false: a settings row a new settings.json leaves out (config/settings.js
//              computeCreation), so the install follows the row's default even after the
//              default changes (agents.stateMode, 4.26); absent: written at creation
//   legacyDefault  a budget row's default under the `legacy` preset (5.13, D16: an install
//              from before 5.13 keeps its old budget; config/budgets.js picks the preset),
//              where `default` is a new install's. A settings row with one is never
//              written at creation either, so it follows the preset
//   doc        one line
//
// Adding an env name: add its row here in the same commit (probe-config-schema
// fails on a root *.js name with no row).

// The `sources` sets rows share.
const ENV_OR_FILE = ["process", "file"];
const ENV_FILE_OR_SETTINGS = ["process", "file", "settings"];
const ENV_ONLY = ["process"];
const ENV_OR_SETTINGS = ["process", "settings"];
// The credential rows' file layer (2.6a), and the integration rows' (2.11): only
// the primary reads such a line in an env file. Every worktree symlinks the
// owner's .env.local, so a dev or probe instance would otherwise use the owner's
// accounts or turn on the owner's integrations.
const PRIMARY_ONLY = ["primary"];

// MIRROR_DEMAND_HOLD_MS: any number <= 0 ("0", "0.0", " 0", "-1") is off;
// unset, empty or not a number is the default 5000; else clamped to 250..20000.
// Only the first word counts, so `0 # off` in an env file is off. config.js
// re-exports it.
export function mirrorDemandHoldMs(raw) {
  const text = typeof raw === "string" ? raw.trim().split(/\s+/)[0] : "";
  const n = text === "" ? NaN : Number(text);
  if (Number.isFinite(n) && n <= 0) return 0;
  return Math.max(250, Math.min(20_000, Number.isFinite(n) ? n : 5000));
}

// A whole number at or above `floor`, else invalid (so the default): the rows
// whose code drops an out-of-range value today instead of clamping it.
function wholeAtLeast(floor) {
  return (raw) => {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    if (!/^-?\d+$/.test(text)) return undefined;
    const n = Number(text);
    return n >= floor ? n : undefined;
  };
}

// A whole number in floor..ceiling, else invalid (the TEST_HISTORY_CACHE_TTL_MS seam: 1 up to
// setTimeout's 2^31-1, the range the daemon itself accepts for --history-cache-ttl-ms).
function wholeBetween(floor, ceiling) {
  const atLeast = wholeAtLeast(floor);
  return (raw) => {
    const n = atLeast(raw);
    return n !== undefined && n <= ceiling ? n : undefined;
  };
}

// A whole number >= 0 raised to at least `floor`, else invalid (the TEST_IDLE_HIBERNATE_MS and
// TEST_MIRROR_EVICT_MS seams).
function wholeRaisedTo(floor) {
  const whole = wholeAtLeast(0);
  return (raw) => {
    const n = whole(raw);
    return n === undefined ? undefined : Math.max(floor, n);
  };
}

// SLEEP_INHIBITOR: "1" (or ac) is ac, display is display, a false word is off;
// anything else is invalid, which resolves to the default off, as today.
export function parseSleepInhibitor(raw) {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (text === "1" || text === "ac") return "ac";
  if (text === "display") return "display";
  if (["0", "off", "false", "no"].includes(text)) return "off";
  return undefined;
}

// SCRIPTORIUM_LINEAR_API_URL (2.6b): a probe's fake Linear. Only an http(s)
// URL on a loopback host, with no userinfo, is valid: anything else is invalid,
// so ignored, and a stray value can never send a key off the machine.
function loopbackHttpUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  let url;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return (url.protocol === "http:" || url.protocol === "https:") && loopback && !url.username && !url.password ? text : undefined;
}

// AGENT_STATE (4.26): legacy, shadow or hooks in any case; anything else is
// invalid, which resolves to the default shadow.
export function parseAgentStateMode(raw) {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return text === "legacy" || text === "shadow" || text === "hooks" ? text : undefined;
}

// AGENT_STOP_CLASSIFIER: english or off in any case, as config.js
// agentStopClassifier reads it; anything else is invalid, which resolves to the
// default english.
export function parseAgentStopClassifier(raw) {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return text === "english" || text === "off" ? text : undefined;
}

const ROWS = [
  // --- The HTTP server and its trust wall ------------------------------------------------------------------
  {
    key: "server.allowedHosts", env: "SCRIPTORIUM_ALLOWED_HOSTS", aliases: ["REPORT_VIEWER_ALLOWED_HOSTS"], type: "list",
    separator: ",", default: [], scope: "user", sources: ENV_OR_FILE,
    doc: "Extra host:port values the trust wall answers beyond loopback on PORT (lowercased); unset: loopback only.",
  },
  {
    key: "server.apiAuth", env: "SCRIPTORIUM_API_AUTH", aliases: ["REPORT_VIEWER_API_AUTH"], type: "enum",
    values: ["off", "report", "enforce"], scope: "user", sources: ENV_OR_FILE, fileModes: ["primary", "dev"],
    doc: "The API token check (api-token.js): off, report (log callers without the token, refuse none) or enforce (refuse them; npm run open authorizes a browser); unset: enforce, off in probe mode",
  },
  {
    key: "server.baseUrl", env: "SCRIPTORIUM_BASE_URL", aliases: ["REPORT_VIEWER_BASE_URL"], type: "url", scope: "user",
    sources: ENV_OR_FILE,
    doc: "Public base URL: its host/origin pass the trust wall and it roots OS-push deep links; unset: http://localhost:<PORT>.",
  },
  {
    key: "server.csp", env: "SCRIPTORIUM_CSP", aliases: ["REPORT_VIEWER_CSP"], type: "enum",
    values: ["enforce", "report-only"], scope: "user", sources: ENV_OR_FILE,
    doc: "The app page's Content-Security-Policy: report-only logs violations as [csp] lines without blocking them (the escape hatch if the policy blocks something you need); unset: enforce",
  },
  {
    key: "server.port", env: "PORT", aliases: [], type: "int", default: 3777, zeroMeans: "value", scope: "user",
    sources: ENV_ONLY,
    doc: "HTTP port the server binds on 127.0.0.1 (also the OS-notification click URL); unset: 3777.",
  },

  // --- Logging (src/server/core/logger.js, phase 4 increment 4.9) ------------------------------------------
  // Shell env or settings.json, never an env file: a .env.local line would
  // silence the info lines probe servers parse.
  {
    key: "logging.level", env: "SCRIPTORIUM_LOG_LEVEL", aliases: ["REPORT_VIEWER_LOG_LEVEL"], type: "enum",
    values: ["debug", "info", "warn", "error"], default: "info", scope: "user", sources: ENV_OR_SETTINGS,
    doc: "Least severe server log line written: debug, info, warn or error (protocol lines always print); unset: info (shell env only).",
  },
  // Log rotation (src/server/core/log-rotate.js, 4.11): the same two sources.
  // Not written at creation, so an install follows the default.
  {
    key: "logging.maxBytes", env: "SCRIPTORIUM_LOG_MAX_BYTES", aliases: ["REPORT_VIEWER_LOG_MAX_BYTES"], type: "bytes",
    default: 10_485_760, min: 1_048_576, zeroMeans: "default", scope: "user", sources: ENV_OR_SETTINGS, settingsCreate: false,
    doc: "The service log (launchd.{out,err}.log, logs/server.log, logs/service.{out,err}.log, when it is the server's own O_APPEND stdout or stderr) past this many bytes is copied to <name>.1 and emptied, checked at boot and every 10 minutes; unset or 0: 10 MiB (10485760); floor 1 MiB (shell env or settings.json).",
  },

  // --- This instance: its mode, state dir, env files and lock ----------------------------------------------
  {
    key: "instance.assumeClone", env: "SCRIPTORIUM_TEST_ASSUME_CLONE", aliases: ["REPORT_VIEWER_TEST_ASSUME_CLONE"],
    type: "bool", default: false, scope: "test", sources: ENV_ONLY, isolation: true,
    doc: "Probe seam: an unset MODE resolves as in a plain clone (primary) though the checkout is a linked worktree; unset: off.",
  },
  {
    key: "instance.binDir", env: "SCRIPTORIUM_BIN_DIR_OVERRIDE", aliases: ["REPORT_VIEWER_BIN_DIR_OVERRIDE"],
    type: "path", scope: "internal", sources: ENV_OR_FILE, isolation: true,
    doc: "Dir for generated agent shims and hooks; set also counts as isolated for Cursor hooks; unset: <checkout>/.viewer-bin.",
  },
  {
    key: "instance.devAllowUpstream", env: "SCRIPTORIUM_DEV_ALLOW_UPSTREAM", aliases: ["REPORT_VIEWER_DEV_ALLOW_UPSTREAM"],
    type: "bool", default: false, scope: "internal", sources: ENV_ONLY, isolation: true,
    doc: "Lets a dev instance reach real upstreams (Slack, Linear, Google, Anthropic) with credentials it was given; ignored on primary and probe; unset: loopback only.",
  },
  {
    key: "instance.envFiles", env: "SCRIPTORIUM_ENV_FILES", aliases: ["REPORT_VIEWER_ENV_FILES"], type: "list",
    separator: ":", scope: "test", sources: ENV_ONLY, isolation: true,
    doc: "Probe-only env files to load, highest priority first (:-separated); unset: <checkout>/.env.local then .env.",
  },
  {
    key: "instance.lockWaitMs", env: "SCRIPTORIUM_LOCK_WAIT_MS", aliases: ["REPORT_VIEWER_LOCK_WAIT_MS"], type: "ms",
    default: 15_000, zeroMeans: "value", parse: wholeAtLeast(0), scope: "tuning", sources: ENV_OR_FILE,
    doc: "How long a boot waits for a live instance lock's holder to exit before refusing (0: refuse at once)",
  },
  {
    key: "instance.mode", env: "SCRIPTORIUM_MODE", aliases: ["REPORT_VIEWER_MODE"], type: "enum",
    values: ["primary", "dev", "probe"], scope: "internal", sources: ENV_ONLY, isolation: true,
    doc: "primary|dev|probe; unset: dev in a linked git worktree, else primary (an invalid value runs as dev)",
  },
  {
    key: "instance.serviceLabel", env: "SCRIPTORIUM_SERVICE_LABEL", aliases: ["REPORT_VIEWER_SERVICE_LABEL"],
    type: "string", default: "local.scriptorium", scope: "internal", sources: ENV_OR_FILE,
    doc: "The launchd label the service scripts and the Restart button manage; letters, digits, . and - (else the default)",
  },
  {
    key: "instance.stateDir", env: "SCRIPTORIUM_STATE_DIR", aliases: ["REPORT_VIEWER_STATE_DIR"], type: "path",
    scope: "user", sources: ENV_ONLY, isolation: true,
    doc: "Where this instance keeps its state; unset: the checkout's .logs if it holds state or is a linked worktree, else the per-user app dir",
  },

  // --- Paths: workspaces, reports, worktrees, file roots ---------------------------------------------------
  {
    key: "paths.defaultProjectDir", env: "SCRIPTORIUM_DEFAULT_PROJECT_DIR",
    aliases: ["REPORT_VIEWER_DEFAULT_PROJECT_DIR"], type: "path", scope: "user", sources: ENV_OR_FILE,
    doc: "Where pickers and new terminals start, the repo ticket worktrees come from, and a file root; unset: the home dir",
  },
  {
    key: "paths.fileRoots", env: "SCRIPTORIUM_FILE_ROOTS", aliases: ["REPORT_VIEWER_FILE_ROOTS"], type: "list",
    separator: ":", scope: "user", sources: ENV_OR_FILE,
    doc: "Allowed roots for the file API wall (:-separated); unset: $HOME, the default project dir if set and present, and the workspaces root.",
  },
  {
    key: "paths.reportsDir", env: "REPORTS_DIR", aliases: [], type: "path", scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Root of per-ticket generated reports the auto-open watcher scans, resolved absolute. Unset: no root, no watcher.",
  },
  {
    key: "paths.workspacesDir", env: "SCRIPTORIUM_WORKSPACES_DIR", aliases: ["REPORT_VIEWER_WORKSPACES_DIR"],
    type: "path", scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Root for new workspace dirs and home folders. Unset: <state dir>/workspaces, or ~/scriptorium-workspaces if in-checkout.",
  },
  {
    key: "paths.worktreesRoot", env: "SCRIPTORIUM_WORKTREES_ROOT", aliases: ["REPORT_VIEWER_WORKTREES_ROOT"],
    type: "path", scope: "internal", sources: ENV_OR_FILE, isolation: true,
    doc: "Requests run worktrees root; set, an isolated instance may reconcile/reap its runs. Unset: ../<checkout dir name>-worktrees.",
  },

  // --- Terminals -------------------------------------------------------------------------------------------
  {
    key: "terminal.zshPath", env: "SCRIPTORIUM_ZSH", aliases: ["REPORT_VIEWER_ZSH"], type: "path", scope: "internal",
    sources: ENV_OR_FILE,
    doc: "The zsh agent launches (Reviews, Fork) run, as given (a missing file reads as no zsh: 409 zsh-missing); unset: /bin/zsh on macOS, else the first zsh on PATH or in the known dirs.",
  },
  {
    key: "terminal.footerRows", env: "SCRIPTORIUM_FOOTER_ROWS", aliases: ["REPORT_VIEWER_FOOTER_ROWS"], type: "int",
    default: 12, min: 4, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Non-blank bottom screen rows the agent activity heuristic reads as the footer; minimum 4; unset 12.",
  },
  {
    key: "terminal.locale", env: "SCRIPTORIUM_TERMINAL_LOCALE", aliases: ["REPORT_VIEWER_TERMINAL_LOCALE"],
    type: "string", scope: "user", sources: ENV_OR_FILE,
    doc: "The shells' LANG/LC_CTYPE; unset or blank: the server's launched LC_ALL, then LANG, the first ending in UTF-8 (or utf8), else en_US.UTF-8. scripts/service.sh install writes the installer's UTF-8 LANG here.",
  },
  {
    key: "terminal.passEnv", env: "SCRIPTORIUM_TERMINAL_PASS_ENV", aliases: ["REPORT_VIEWER_TERMINAL_PASS_ENV"],
    type: "list", separator: ",", default: [], scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Env names every child keeps (terminal, agent and tool alike) though the schema rule drops them, comma-separated; each from the launch env, else an env file; a credential or instance name (isolation, shell-env-only, primary-only or instance.* row) is skipped with a warning. Unset: none.",
  },
  {
    key: "terminal.transcriptTailBytes", env: "SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES",
    aliases: ["REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES"], type: "bytes", default: 10_485_760, legacyDefault: 31_457_280,
    min: 1_048_576, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Transcript tail cap in bytes kept for replay (trimmed at 1.5x); unset or 0: 10 MiB (30 MiB on an install from before 5.13); floor 1 MiB.",
  },
  {
    key: "terminal.transcriptIdleDays", env: "SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS",
    aliases: ["REPORT_VIEWER_TRANSCRIPT_IDLE_DAYS"], type: "int", default: 14, legacyDefault: 0, min: 0, max: 3650,
    zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Retention trims an exited terminal's transcript idle this many days to its last TRANSCRIPT_IDLE_TAIL_BYTES; 0: off. Unset: 14 (0 on an install from before 5.13).",
  },
  {
    key: "terminal.transcriptIdleTailBytes", env: "SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES",
    aliases: ["REPORT_VIEWER_TRANSCRIPT_IDLE_TAIL_BYTES"], type: "bytes", default: 1_048_576, min: 65_536,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Bytes an idle or over-budget transcript keeps when retention trims it (min 64 KiB). Unset or 0: 1 MiB.",
  },
  {
    key: "terminal.transcriptBudgetBytes", env: "SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES",
    aliases: ["REPORT_VIEWER_TRANSCRIPT_BUDGET_BYTES"], type: "bytes", default: 2_147_483_648, legacyDefault: 0,
    zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Total transcript bytes retention trims down to, oldest exited terminal first; 0: off. Unset: 2 GiB (0 on an install from before 5.13).",
  },
  {
    key: "terminal.webgl", env: "SCRIPTORIUM_WEBGL", aliases: ["REPORT_VIEWER_WEBGL"], type: "bool", default: false,
    scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Renders terminals with the xterm WebGL addon (DOM fallback per terminal on failure); unset: off (DOM renderer).",
  },
  {
    // Phase 5 increment 5.20a: served as /api/config terminalScrollback, the
    // depth of every browser xterm (workspace, Reviews, the Requests peek).
    // 5.20 set D16's defaults: 20000 on a new install, 50000 on one from before
    // 5.13 (a BUDGET_KEYS entry).
    key: "terminal.browserScrollback", env: "SCRIPTORIUM_BROWSER_SCROLLBACK",
    aliases: ["REPORT_VIEWER_BROWSER_SCROLLBACK"], type: "int", default: 20_000, legacyDefault: 50_000, min: 1000,
    max: 200_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Scrollback rows each browser terminal keeps (served as /api/config terminalScrollback); unset or 0: 20000 (50000 on an install from before 5.13); clamped to 1000..200000.",
  },

  // --- Storage retention (src/server/core/retention.js, phase 5 increment 5.14) ----------------------------
  {
    key: "retention.mode", env: "SCRIPTORIUM_RETENTION", aliases: ["REPORT_VIEWER_RETENTION"], type: "enum",
    values: ["enforce", "report"], default: "enforce", legacyDefault: "report", scope: "user", sources: ENV_OR_FILE,
    doc: "enforce: the daily pass removes and trims what the storage budgets name; report: it only lists them (Apply now still acts). Unset: enforce (report on an install from before 5.13).",
  },
  {
    key: "test.retentionHoldMs", env: "SCRIPTORIUM_TEST_RETENTION_HOLD_MS",
    aliases: ["REPORT_VIEWER_TEST_RETENTION_HOLD_MS"], type: "ms", default: 0, min: 0, zeroMeans: "default",
    scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: holds a retention pass this many ms before each remove or trim (probe mode only); unset: 0.",
  },

  // --- Idle hibernation and the terminal caps (src/server/terminals/hibernation.js, 5.22) -------------------
  {
    key: "terminal.idleHibernateHours", env: "SCRIPTORIUM_IDLE_HIBERNATE_HOURS",
    aliases: ["REPORT_VIEWER_IDLE_HIBERNATE_HOURS"], type: "int", default: 0, min: 0, max: 720, zeroMeans: "value",
    scope: "user", sources: ENV_OR_FILE,
    doc: "Hibernates a terminal nobody viewed and that printed nothing for this many hours, when only its shell or a resumable agent runs (a 5-minute sweep, at most 4 each); 0: off. Unset: 0.",
  },
  {
    key: "terminal.softCap", env: "SCRIPTORIUM_TERMINAL_SOFT_CAP", aliases: ["REPORT_VIEWER_TERMINAL_SOFT_CAP"],
    type: "int", default: 20, legacyDefault: 0, min: 0, max: 10_000, zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Open terminals past which one system card suggests Close or Hibernate (once per crossing); 0: off. Unset: 20 (0 on an install from before 5.13).",
  },
  {
    key: "terminal.hardCap", env: "SCRIPTORIUM_TERMINAL_HARD_CAP", aliases: ["REPORT_VIEWER_TERMINAL_HARD_CAP"],
    type: "int", default: 0, min: 0, max: 10_000, zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Open terminals at which POST /api/terminals answers 429 terminal-cap until one is closed or hibernated; 0: off. Unset: 0.",
  },
  {
    key: "test.idleHibernateMs", env: "SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS",
    aliases: ["REPORT_VIEWER_TEST_IDLE_HIBERNATE_MS"], type: "ms", zeroMeans: "value", parse: wholeRaisedTo(200),
    scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: idle hibernation's quiet window in ms (min 200) while IDLE_HIBERNATE_HOURS is set; the sweep runs every max(100, ms/4) (probe mode only). Unset: the hours, 5-minute sweep.",
  },

  // --- The ptyhost daemons ---------------------------------------------------------------------------------
  {
    key: "ptyhost.bufferBytes", env: "SCRIPTORIUM_PTYHOST_BUFFER_BYTES", aliases: ["REPORT_VIEWER_PTYHOST_BUFFER_BYTES"],
    type: "bytes", default: 8_388_608, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Daemon send-backlog cap in bytes before it drops the server link (daemon floor 64 KiB). Unset or 0: 8 MiB.",
  },
  {
    key: "ptyhost.handshakeIdleMs", env: "SCRIPTORIUM_PTYHOST_HANDSHAKE_IDLE_MS",
    aliases: ["REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS"], type: "ms", default: 5000, min: 50, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Ptyhost handshake idle timeout in ms, reset by progress; mirror read wait is max(5000, 3x). Unset or 0: 5000.",
  },
  {
    key: "ptyhost.pendingInputBytes", env: "SCRIPTORIUM_PTYHOST_PENDING_INPUT_BYTES",
    aliases: ["REPORT_VIEWER_PTYHOST_PENDING_INPUT_BYTES"], type: "bytes", default: 1_048_576, min: 65_536,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Cap in bytes on input queued for a ptyhost link that is down (min 64 KiB). Unset or 0: 1 MiB.",
  },
  {
    key: "ptyhost.restoreConcurrency", env: "SCRIPTORIUM_PTYHOST_RESTORE_CONCURRENCY",
    aliases: ["REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY"], type: "int", default: 4, min: 1, max: 16,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Live ptyhost daemons re-adopted (handshaking) at once during boot restore, 1..16. Unset or 0: 4.",
  },
  {
    key: "ptyhost.testLegacyInputWriter", env: "SCRIPTORIUM_PTYHOST_TEST_LEGACY_INPUT_WRITER",
    aliases: ["REPORT_VIEWER_PTYHOST_TEST_LEGACY_INPUT_WRITER"], type: "bool", default: false, scope: "test",
    sources: ENV_OR_FILE,
    doc: "1: ptyhost daemons use the pre-queue input writer (probe-ptyhost); passed to each new daemon as --test-legacy-input-writer 1",
  },
  {
    key: "test.ptyhostHelloV", env: "SCRIPTORIUM_TEST_PTYHOST_HELLO_V",
    aliases: ["REPORT_VIEWER_TEST_PTYHOST_HELLO_V"], type: "int", zeroMeans: "value", parse: wholeAtLeast(0),
    scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: the protocol version each new ptyhost daemon reports in HELLO, passed as --test-hello-v (probe mode off the default state dir only). Unset: the daemon's own.",
  },
  {
    key: "test.historyCacheTtlMs", env: "SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS",
    aliases: ["REPORT_VIEWER_TEST_HISTORY_CACHE_TTL_MS"], type: "ms", zeroMeans: "value",
    parse: wholeBetween(1, 2 ** 31 - 1), scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: ms each new ptyhost daemon keeps its cached HISTORY frame after its last send drains or closes (1..2^31-1), passed as --history-cache-ttl-ms (probe mode off the default state dir only). Unset: 30 s.",
  },

  // --- The server-side terminal mirror ---------------------------------------------------------------------
  {
    key: "mirror.demandHoldMs", env: "SCRIPTORIUM_MIRROR_DEMAND_HOLD_MS",
    aliases: ["REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS"], type: "ms", default: 5000, zeroMeans: "unbounded",
    parse: mirrorDemandHoldMs, scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max ms a first viewer replay holds the mirror-parse head (boot hold min(1500, this)); 0 or less = off; else 250..20000; unset: 5000.",
  },
  {
    key: "mirror.lazySeed", env: "SCRIPTORIUM_LAZY_SEED", aliases: ["REPORT_VIEWER_LAZY_SEED"], type: "bool",
    default: true, scope: "internal", sources: ENV_OR_FILE,
    doc: "Seeds dead/exited terminal mirrors on demand via a bounded pool; 0 seeds every restored mirror at boot; unset: on.",
  },
  {
    key: "mirror.seedConcurrency", env: "SCRIPTORIUM_MIRROR_SEED_CONCURRENCY",
    aliases: ["REPORT_VIEWER_MIRROR_SEED_CONCURRENCY"], type: "int", default: 2, min: 1, max: 16, zeroMeans: "unbounded",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Concurrent background terminal-mirror parses (with LAZY_SEED on); 0 = unbounded; unset: 2.",
  },
  // Mirror eviction (src/server/terminals/mirror-budget.js, phase 5 increment 5.20).
  {
    key: "mirror.idleEvictMin", env: "SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN",
    aliases: ["REPORT_VIEWER_MIRROR_IDLE_EVICT_MIN"], type: "int", default: 30, legacyDefault: 0, min: 0, max: 10_080,
    zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Frees the server mirror of an exited, hibernated or dead terminal nobody viewed for this many minutes (the next view reseeds it from the transcript; a 60 s sweep); 0: off. Unset: 30 (0 on an install from before 5.13).",
  },
  {
    key: "mirror.budgetMb", env: "SCRIPTORIUM_MIRROR_BUDGET_MB", aliases: ["REPORT_VIEWER_MIRROR_BUDGET_MB"],
    type: "int", default: 512, legacyDefault: 0, min: 0, max: 1_048_576, zeroMeans: "value", scope: "user",
    sources: ENV_OR_FILE,
    doc: "MiB all server mirrors may hold before the sweep frees exited, hibernated or dead ones, least recently viewed first (live ones count, never freed); 0: off. Unset: 512 (0 on an install from before 5.13).",
  },
  {
    key: "test.mirrorEvictMs", env: "SCRIPTORIUM_TEST_MIRROR_EVICT_MS",
    aliases: ["REPORT_VIEWER_TEST_MIRROR_EVICT_MS"], type: "ms", zeroMeans: "value", parse: wholeRaisedTo(200),
    scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: mirror eviction's idle window in ms (min 200) while MIRROR_IDLE_EVICT_MIN or MIRROR_BUDGET_MB is set; the sweep runs every max(100, ms/4) (probe mode off the default state dir only). Unset: the minutes, 60 s sweep.",
  },

  // --- Screen sampling -------------------------------------------------------------------------------------
  {
    key: "screen.enabled", env: "SCRIPTORIUM_SCREEN_STATE", aliases: ["REPORT_VIEWER_SCREEN_STATE"], type: "bool",
    default: true, scope: "internal", sources: ENV_OR_FILE,
    doc: "Headless-xterm screen mirror for exact reconnect snapshots; 0 falls back to raw replay; unset: on.",
  },
  {
    key: "screen.sampleMs", env: "SCRIPTORIUM_SCREEN_SAMPLE_MS", aliases: ["REPORT_VIEWER_SCREEN_SAMPLE_MS"], type: "ms",
    default: 300, min: 50, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Throttle in ms between agent footer samples of the terminal mirror; unset: 300",
  },
  {
    key: "screen.scrollback", env: "SCRIPTORIUM_SCREEN_SCROLLBACK", aliases: ["REPORT_VIEWER_SCREEN_SCROLLBACK"],
    type: "int", default: 20_000, min: 1000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Scrollback rows each headless screen mirror keeps for reconnect snapshots; unset or 0: 20000; floor 1000.",
  },

  // --- The agent signal spool ------------------------------------------------------------------------------
  {
    key: "signal.pendingGraceMs", env: "SCRIPTORIUM_SIGNAL_SPOOL_PENDING_GRACE_MS",
    aliases: ["REPORT_VIEWER_SIGNAL_SPOOL_PENDING_GRACE_MS"], type: "ms", default: 5000, min: 3000, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Age in ms before an in-flight .pending spool entry is reclaimed or replayed; unset: 5000",
  },
  {
    key: "signal.replayMs", env: "SCRIPTORIUM_SIGNAL_SPOOL_REPLAY_MS", aliases: ["REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS"],
    type: "ms", default: 2000, min: 250, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Interval in ms between signal spool replay passes; unset: 2000",
  },
  {
    key: "signal.spoolMax", env: "SCRIPTORIUM_SIGNAL_SPOOL_MAX", aliases: ["REPORT_VIEWER_SIGNAL_SPOOL_MAX"], type: "int",
    default: 500, min: 1, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max agent signal spool entries kept, oldest dropped past it; unset: 500",
  },

  // --- Agent CLIs, activity, recovery and transcripts ------------------------------------------------------
  {
    key: "agents.activity.cursorTurnSettleMs", env: "SCRIPTORIUM_CURSOR_TURN_SETTLE_MS",
    aliases: ["REPORT_VIEWER_CURSOR_TURN_SETTLE_MS"], type: "ms", default: 60_000, zeroMeans: "value",
    emptyMeans: "value", parse: wholeAtLeast(0), scope: "tuning", sources: ENV_OR_FILE,
    doc: "Ms to wait out a still-busy Cursor footer after a stop hook; 0 keeps only the short fence; unset 60000.",
  },
  {
    key: "agents.activity.finishFallbackMs", env: "SCRIPTORIUM_AI_FINISH_FALLBACK_MS",
    aliases: ["REPORT_VIEWER_AI_FINISH_FALLBACK_MS"], type: "ms", default: 120_000, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Safety-net ms before a hook-capable agent turn counts as finished without its stop signal; unset 120000.",
  },
  {
    key: "agents.activity.finishNotifyDebounceMs", env: "SCRIPTORIUM_AGENT_FINISH_DEBOUNCE_MS",
    aliases: ["REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS"], type: "ms", default: 8000, zeroMeans: "value",
    emptyMeans: "value", parse: wholeAtLeast(0), scope: "tuning", sources: ENV_OR_FILE,
    doc: "Holds an agent work-complete notification this many ms to coalesce phases; 0 fires at once; unset 8000.",
  },
  {
    key: "agents.activity.historyRecallMs", env: "SCRIPTORIUM_AI_HISTORY_RECALL_MS",
    aliases: ["REPORT_VIEWER_AI_HISTORY_RECALL_MS"], type: "ms", default: 1000, zeroMeans: "default",
    parse: wholeAtLeast(100), scope: "tuning", sources: ENV_OR_FILE,
    doc: "Window in ms in which Enter after an Up-arrow history recall counts as a non-empty submit; unset 1000.",
  },
  {
    key: "agents.agentPath", env: "SCRIPTORIUM_AGENT_PATH",
    aliases: ["REPORT_VIEWER_REAL_AGENT", "REPORT_VIEWER_AGENT_PATH"], type: "path", emptyMeans: "unset", scope: "user",
    sources: ENV_OR_FILE, exportAs: "REPORT_VIEWER_REAL_AGENT",
    doc: "The Cursor agent CLI the shims run (an empty spelling counts as unset); unset: ~/.local/bin/agent, then cursor-agent on the PATH",
  },
  {
    key: "agents.claudePath", env: "SCRIPTORIUM_CLAUDE_PATH",
    aliases: ["REPORT_VIEWER_REAL_CLAUDE", "REPORT_VIEWER_CLAUDE_PATH", "REPORT_VIEWER_CLAUDE_BIN"], type: "path",
    emptyMeans: "unset", scope: "user", sources: ENV_OR_FILE, exportAs: "REPORT_VIEWER_REAL_CLAUDE",
    doc: "The claude CLI the shims run (an empty spelling counts as unset); unset: the first claude on the PATH, then the known dirs",
  },
  {
    key: "agents.claudeTranscriptRoot", env: "SCRIPTORIUM_CLAUDE_TRANSCRIPT_ROOT",
    aliases: ["REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Claude transcript projects root trusted for recovery/resume; unset: $CLAUDE_CONFIG_DIR or ~/.claude, then /projects.",
  },
  {
    key: "agents.codexEffort", env: "SCRIPTORIUM_CODEX_EFFORT", aliases: ["REPORT_VIEWER_CODEX_EFFORT"], type: "string",
    scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Codex model_reasoning_effort the terminal wrapper and Reviews pin (e.g. ultra); unset: the user's Codex config decides.",
  },
  {
    key: "agents.codexLegacyOverrides", env: "SCRIPTORIUM_CODEX_LEGACY_OVERRIDES",
    aliases: ["REPORT_VIEWER_CODEX_LEGACY_OVERRIDES"], type: "bool", default: false, scope: "user",
    sources: ENV_FILE_OR_SETTINGS,
    doc: "Codex wrapper also renders tui.status_line, an empty terminal title and notify=[]; unset: the user's Codex config.",
  },
  {
    key: "agents.codexModel", env: "SCRIPTORIUM_CODEX_MODEL", aliases: ["REPORT_VIEWER_CODEX_MODEL"], type: "string",
    scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "--model for app-internal Codex runs (Ask Slack, window descriptions); unset: the CLI's built-in default.",
  },
  {
    key: "agents.codexPath", env: "SCRIPTORIUM_CODEX_PATH",
    aliases: ["REPORT_VIEWER_REAL_CODEX", "REPORT_VIEWER_CODEX_PATH"], type: "path", emptyMeans: "unset", scope: "user",
    sources: ENV_OR_FILE, exportAs: "REPORT_VIEWER_REAL_CODEX",
    doc: "The codex CLI the shims run (an empty spelling counts as unset); unset: the first codex on the PATH, then the known dirs",
  },
  {
    key: "agents.codexStateDb", env: "SCRIPTORIUM_CODEX_STATE_DB", aliases: ["REPORT_VIEWER_CODEX_STATE_DB"],
    type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Codex state SQLite read for exact session recovery; unset: $CODEX_SQLITE_HOME, $CODEX_HOME or ~/.codex, /state_5.sqlite.",
  },
  {
    key: "agents.codexTranscriptRoot", env: "SCRIPTORIUM_CODEX_TRANSCRIPT_ROOT",
    aliases: ["REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Codex rollout transcript root trusted for recovery/resume; unset: $CODEX_HOME or ~/.codex, then /sessions.",
  },
  {
    key: "agents.cursorChatRoot", env: "SCRIPTORIUM_CURSOR_CHAT_ROOT", aliases: ["REPORT_VIEWER_CURSOR_CHAT_ROOT"],
    type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Cursor chat-store root trusted for recovery, resume and window descriptions; unset: ~/.cursor/chats.",
  },
  {
    key: "agents.cursorTranscriptRoot", env: "SCRIPTORIUM_CURSOR_TRANSCRIPT_ROOT",
    aliases: ["REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Cursor projects root trusted after the chat root for resume identity and window descriptions; unset: ~/.cursor/projects.",
  },
  {
    key: "agents.fork.enabled", env: "SCRIPTORIUM_AGENT_FORK", aliases: ["REPORT_VIEWER_AGENT_FORK"], type: "bool",
    default: true, scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Shows the agent chip's Fork button and accepts fork requests (claude, codex); 0 turns it off; on when unset.",
  },
  {
    key: "agents.psSnapshotTtlMs", env: "SCRIPTORIUM_AGENT_PS_TTL_MS", aliases: ["REPORT_VIEWER_AGENT_PS_TTL_MS"],
    type: "ms", default: 500, zeroMeans: "value", emptyMeans: "value", parse: wholeAtLeast(0), scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "TTL in ms of the memoized ps process-tree snapshot agent recovery shares per pass; 0 disables the memo; unset: 500.",
  },
  {
    key: "agents.resumeAssumeYolo", env: "SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO",
    aliases: ["REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO"], type: "bool", default: false, scope: "user",
    sources: ENV_OR_SETTINGS,
    doc: "Resumes an agent whose permission mode is unrecorded in bypass mode; unset: ask mode (shell env only).",
  },
  {
    key: "agents.reviewsCodexBypass", env: "SCRIPTORIUM_REVIEWS_CODEX_BYPASS",
    aliases: ["REPORT_VIEWER_REVIEWS_CODEX_BYPASS"], type: "bool", default: false, scope: "user",
    sources: ENV_OR_SETTINGS,
    doc: "Launches Reviews' Codex with approvals and sandbox off. Unset: workspace-write sandbox, on-request approvals.",
  },
  {
    key: "agents.searchDirs", env: "SCRIPTORIUM_AGENT_SEARCH_DIRS", aliases: ["REPORT_VIEWER_AGENT_SEARCH_DIRS"],
    type: "list", separator: ":", emptyMeans: "value", scope: "test", sources: ENV_OR_FILE,
    doc: "Dirs replacing the agent CLIs' known dirs and terminal PATH prefix (isolated boots only); unset: Homebrew + home dirs.",
  },
  {
    // Read once at boot (server.js, SETTINGS.live); never written into a new
    // settings.json, so 4.27's default flip reaches every install.
    key: "agents.stateMode", env: "SCRIPTORIUM_AGENT_STATE", aliases: ["REPORT_VIEWER_AGENT_STATE"], type: "enum",
    values: ["legacy", "shadow", "hooks"], default: "shadow", parse: parseAgentStateMode, scope: "user",
    sources: ENV_OR_SETTINGS, settingsCreate: false,
    doc: "Agent turn state: legacy (screen rules), shadow (legacy + hooks-first evidence in agent-state-shadow.json) or hooks; unset: shadow (shell env only).",
  },
  {
    key: "agents.stopClassifier", env: "SCRIPTORIUM_AGENT_STOP_CLASSIFIER",
    aliases: ["REPORT_VIEWER_AGENT_STOP_CLASSIFIER"], type: "enum", values: ["english", "off"], default: "english",
    parse: parseAgentStopClassifier, scope: "tuning", sources: ENV_OR_FILE,
    doc: "Reads an agent Stop's final message for waiting/running (English only); off reads none, hooks and screen decide; unset: english.",
  },

  // --- Features --------------------------------------------------------------------------------------------
  {
    key: "features.tasks", env: "SCRIPTORIUM_TASKS", aliases: ["REPORT_VIEWER_TASKS"], type: "bool", default: false,
    scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Enables the WAKE task system (store, sweep, tasks.json, Slack wake watches); unset: off.",
  },

  // --- The browser page (public/) --------------------------------------------------------------------------
  {
    // Phase 5 increment 5.9: served as /api/config autoReload, read by
    // public/js/update-banner.js. Not a budget (not in BUDGET_KEYS), but D16's
    // rule holds: an install from before 5.13 (the legacy preset) keeps the
    // banner-only behaviour.
    key: "fe.autoReload", env: "SCRIPTORIUM_FE_AUTO_RELOAD", aliases: ["REPORT_VIEWER_FE_AUTO_RELOAD"], type: "bool",
    default: true, legacyDefault: false, scope: "user", sources: ENV_OR_FILE,
    doc: "After a restart into new page code, a hidden tab holding no draft reloads itself (after a 2-10 s jitter) instead of only showing the Reload banner (served as /api/config autoReload); unset: on (off on an install from before 5.13).",
  },

  // --- Integrations: each one's opt-in flag and its own paths and probe seams ------------------------------
  {
    key: "integrations.claudeAccounts.cswapPath", env: "SCRIPTORIUM_CSWAP_PATH", aliases: ["REPORT_VIEWER_CSWAP_PATH"],
    type: "path", scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "cswap executable for Claude account routing; set also lets an isolated instance enable it; unset: ~/.local/bin/cswap.",
  },
  {
    key: "integrations.claudeAccounts.enabled", env: "SCRIPTORIUM_CLAUDE_ACCOUNTS",
    aliases: ["REPORT_VIEWER_CLAUDE_ACCOUNTS"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Enables cswap Claude account routing when the cswap file exists; isolated also needs CSWAP_PATH; unset: off.",
  },
  {
    key: "integrations.claudeUsage.enabled", env: "SCRIPTORIUM_CLAUDE_USAGE", aliases: ["REPORT_VIEWER_CLAUDE_USAGE"],
    type: "bool", default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "The usage plugin's claudeOauth feature: the Claude usage read (the Keychain token, or ~/.claude/.credentials.json off macOS, to the usage API); isolated also needs CLAUDE_USAGE_URL; unset: off.",
  },
  {
    key: "integrations.claudeUsage.url", env: "SCRIPTORIUM_CLAUDE_USAGE_URL", aliases: ["REPORT_VIEWER_CLAUDE_USAGE_URL"],
    type: "url", scope: "test", sources: ENV_OR_FILE,
    doc: "Claude OAuth usage endpoint (probe fake); set also lets an isolated CLAUDE_USAGE=1 run; unset: the public usage API.",
  },
  {
    key: "integrations.codexLiveUsage.enabled", env: "SCRIPTORIUM_CODEX_LIVE_USAGE",
    aliases: ["REPORT_VIEWER_CODEX_LIVE_USAGE"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "The usage plugin's codexLive feature: the live Codex rate-limit read (codex app-server) and monthly credit analytics; unset: rollout files only.",
  },
  {
    key: "integrations.cursorUsage.apiBase", env: "SCRIPTORIUM_CURSOR_USAGE_API_BASE",
    aliases: ["REPORT_VIEWER_CURSOR_USAGE_API_BASE"], type: "url", default: "https://api2.cursor.sh", scope: "test",
    sources: ENV_OR_FILE,
    doc: "Cursor API base for usage reads and token refresh (trailing slash stripped); unset: https://api2.cursor.sh.",
  },
  {
    key: "integrations.cursorUsage.enabled", env: "SCRIPTORIUM_CURSOR_USAGE", aliases: ["REPORT_VIEWER_CURSOR_USAGE"],
    type: "bool", default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "The usage plugin's cursor feature: the Cursor usage read (Keychain token to the dashboard API); isolated also needs the fixture; unset: off.",
  },
  {
    key: "integrations.cursorUsage.fixture", env: "SCRIPTORIUM_CURSOR_USAGE_FIXTURE",
    aliases: ["REPORT_VIEWER_CURSOR_USAGE_FIXTURE"], type: "path", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "JSON file the Cursor usage reader reads instead of the live API; lets an isolated =1 run; unset: none.",
  },
  {
    key: "integrations.cursorUsage.stateDb", env: "SCRIPTORIUM_CURSOR_STATE_DB",
    aliases: ["REPORT_VIEWER_CURSOR_STATE_DB"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Cursor state DB read for the usage access token when Keychain has none; unset: Cursor's globalStorage state.vscdb.",
  },
  {
    key: "integrations.gcal.enabled", env: "SCRIPTORIUM_GCAL", aliases: ["REPORT_VIEWER_GCAL"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, restartRequired: false,
    doc: "Turns the Calendar integration on or off, at once (no restart); unset: settings.json decides.",
  },
  {
    key: "integrations.gmail.enabled", env: "SCRIPTORIUM_GMAIL", aliases: ["REPORT_VIEWER_GMAIL"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, restartRequired: false,
    doc: "Turns the Gmail integration on or off, at once (no restart); unset: settings.json decides.",
  },
  {
    key: "integrations.linear.enabled", env: "SCRIPTORIUM_LINEAR", aliases: ["REPORT_VIEWER_LINEAR"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, restartRequired: false,
    doc: "Turns the Linear integration on or off, at once (no restart); unset: settings.json decides.",
  },
  {
    key: "integrations.linearDesktopOpen.enabled", env: "SCRIPTORIUM_LINEAR_DESKTOP_OPEN",
    aliases: ["REPORT_VIEWER_LINEAR_DESKTOP_OPEN"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Opens linear.app links in the Linear desktop app (macOS, primary instance only); unset: the web app opens.",
  },
  {
    key: "integrations.linearDesktopOpen.log", env: "SCRIPTORIUM_LINEAR_DESKTOP_OPEN_LOG",
    aliases: ["REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG"], type: "path", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: records the Linear deep link to this file instead of opening it; ignored on the primary; unset: none.",
  },
  {
    key: "integrations.notionDesktopOpen.enabled", env: "SCRIPTORIUM_NOTION_DESKTOP_OPEN",
    aliases: ["REPORT_VIEWER_NOTION_DESKTOP_OPEN"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Opens Notion page links in the Notion desktop app (macOS, primary instance only); unset: the browser opens them.",
  },
  {
    key: "integrations.notionDesktopOpen.log", env: "SCRIPTORIUM_NOTION_DESKTOP_OPEN_LOG",
    aliases: ["REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG"], type: "path", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: records the Notion deep link to this file instead of opening it; ignored on the primary; unset: none.",
  },
  {
    key: "integrations.prReviews.enabled", env: "SCRIPTORIUM_PR_REVIEWS", aliases: ["REPORT_VIEWER_PR_REVIEWS"],
    type: "bool", default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Polls GitHub for review requests (the Reviews page); an isolated instance also needs PR_REVIEWS_GH; unset: off.",
  },
  {
    key: "integrations.prReviews.fakeJq", env: "SCRIPTORIUM_PR_REVIEWS_FAKE_JQ",
    aliases: ["REPORT_VIEWER_PR_REVIEWS_FAKE_JQ"], type: "string", scope: "test", sources: ENV_OR_FILE,
    doc: "real: the probes' fake gh applies --jq with the system jq; the server ignores it",
  },
  {
    key: "integrations.prReviews.fixtureDir", env: "SCRIPTORIUM_PR_REVIEWS_FIXTURE_DIR",
    aliases: ["REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "The probes' fake gh reads its canned GitHub answers here; the server ignores it",
  },
  {
    key: "integrations.prReviews.ghLog", env: "SCRIPTORIUM_PR_REVIEWS_GH_LOG",
    aliases: ["REPORT_VIEWER_PR_REVIEWS_GH_LOG"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "The probes' fake gh records each call here; the server ignores it",
  },
  {
    key: "integrations.prReviews.ghPath", env: "SCRIPTORIUM_PR_REVIEWS_GH", aliases: ["REPORT_VIEWER_PR_REVIEWS_GH"],
    type: "path", scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "GitHub CLI binary for Reviews; an isolated =1 needs it set. Unset: Homebrew gh if present, else gh on PATH.",
  },
  {
    key: "integrations.reportWatch.enabled", env: "SCRIPTORIUM_REPORTS_WATCH", aliases: ["REPORT_VIEWER_REPORTS_WATCH"],
    type: "bool", default: true, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Runs the auto-open watcher over REPORTS_DIR; 0 turns it off. Unset: on whenever REPORTS_DIR is set.",
  },
  {
    key: "integrations.requests.enabled", env: "SCRIPTORIUM_REQUESTS", aliases: ["REPORT_VIEWER_REQUESTS"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Turns on the requests plugin: the Requests console (autonomous bypass-mode agents that merge into this checkout). Unset: off; its /api/requests paths answer the plugin host's 503. The Restart route is core's either way.",
  },
  {
    key: "integrations.slack.enabled", env: "SCRIPTORIUM_SLACK", aliases: ["REPORT_VIEWER_SLACK"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, restartRequired: false,
    doc: "Turns the Slack integration on or off, at once (no restart); unset: settings.json decides.",
  },
  {
    key: "integrations.slackDesktopOpen.enabled", env: "SCRIPTORIUM_SLACK_DESKTOP_OPEN",
    aliases: ["REPORT_VIEWER_SLACK_DESKTOP_OPEN"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Opens Slack links in the desktop app (macOS, live instance only). Unset: the browser opens the https link.",
  },
  {
    key: "integrations.slackDesktopOpen.logPath", env: "SCRIPTORIUM_SLACK_DESKTOP_OPEN_LOG",
    aliases: ["REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG"], type: "path", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "Records /api/slack/open deep links to this file instead of opening (isolated instances only). Unset: none.",
  },
  {
    key: "integrations.ticketWorktrees.enabled", env: "SCRIPTORIUM_TICKET_WORKTREES",
    aliases: ["REPORT_VIEWER_TICKET_WORKTREES"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Turns on the ticket-worktrees plugin: a ticket's terminal button opens its git worktree. Unset: off (no ticket buttons; the base dir).",
  },
  {
    key: "integrations.ticketWorktrees.repo", env: "SCRIPTORIUM_TICKET_WORKTREES_REPO",
    aliases: ["REPORT_VIEWER_TICKET_WORKTREES_REPO"], type: "path",
    default: "", scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "The repo ticket worktrees are looked up in after a workspace's or team's own (a leading ~ is your home); unset: the default project dir.",
  },
  {
    key: "integrations.usage.enabled", env: "SCRIPTORIUM_PLUGIN_USAGE", aliases: ["REPORT_VIEWER_PLUGIN_USAGE"],
    // Never written into a new settings.json: a stored false would be an explicit
    // off, ahead of the provider rows (plugin-host.js enableByFeature).
    type: "bool", default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, settingsCreate: false,
    doc: "Turns on the usage plugin (the top-bar usage bar: Codex rollouts, plus each provider its own row turns on, which also turns the plugin on); 0 turns it off with every provider. Unset: on when a provider row is on, else off.",
  },
  {
    key: "integrations.google.enabled", env: "SCRIPTORIUM_PLUGIN_GOOGLE", aliases: ["REPORT_VIEWER_PLUGIN_GOOGLE"],
    // Env only: settings.json never holds it, so /api/config.integrations and
    // the Settings list are unchanged; Gmail and Calendar keep their own rows.
    type: "bool", default: false, scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "0 turns the google plugin (the Gmail and Calendar chips) off at boot; unset: on, with Gmail and Calendar each gated live by integrations.gmail.enabled and integrations.gcal.enabled.",
  },
  {
    key: "integrations.wechat.enabled", env: "SCRIPTORIUM_WECHAT", aliases: ["REPORT_VIEWER_WECHAT"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Shows the WeChat unread chip from the Dock badge; an isolated =1 also needs the fixture. Unset: off.",
  },
  {
    key: "integrations.wechat.fixturePath", env: "SCRIPTORIUM_WECHAT_FIXTURE", aliases: ["REPORT_VIEWER_WECHAT_FIXTURE"],
    type: "path", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "JSON file standing in for lsappinfo and the WeChat app; enables an isolated =1. Unset: real app reads.",
  },
  {
    key: "integrations.wechat.openLogPath", env: "SCRIPTORIUM_WECHAT_OPEN_LOG",
    aliases: ["REPORT_VIEWER_WECHAT_OPEN_LOG"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Records WeChat open argv here instead of running open. Unset: <state dir>/wechat-open.log with a fixture, else none.",
  },
  {
    key: "integrations.whatsapp.appRunning", env: "SCRIPTORIUM_WHATSAPP_APP_RUNNING",
    aliases: ["REPORT_VIEWER_WHATSAPP_APP_RUNNING"], type: "bool", scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: pins whether WhatsApp counts as running (1 yes, 0 no); unset: detected with pgrep.",
  },
  {
    key: "integrations.whatsapp.dbPath", env: "SCRIPTORIUM_WHATSAPP_DB", aliases: ["REPORT_VIEWER_WHATSAPP_DB"],
    type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "WhatsApp ChatStorage.sqlite path; an isolated =1 needs it and _PREFS. Unset: the app's group-container store.",
  },
  {
    key: "integrations.whatsapp.enabled", env: "SCRIPTORIUM_WHATSAPP", aliases: ["REPORT_VIEWER_WHATSAPP"], type: "bool",
    default: false, scope: "integration", sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY, isolation: true,
    doc: "Shows the WhatsApp unread chip from its local chat store; an isolated =1 needs both fixtures. Unset: off.",
  },
  {
    key: "integrations.whatsapp.openLog", env: "SCRIPTORIUM_WHATSAPP_OPEN_LOG",
    aliases: ["REPORT_VIEWER_WHATSAPP_OPEN_LOG"], type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: appends /api/whatsapp/open argv to this file instead of running open; unset: launches for real.",
  },
  {
    key: "integrations.whatsapp.prefsPath", env: "SCRIPTORIUM_WHATSAPP_PREFS", aliases: ["REPORT_VIEWER_WHATSAPP_PREFS"],
    type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "WhatsApp shared-prefs plist (own id for mentions); an isolated =1 needs it and _DB. Unset: the app's plist.",
  },
  {
    key: "integrations.windowDescriptions.claudePath", env: "SCRIPTORIUM_WINDOW_DESCRIPTIONS_CLAUDE",
    aliases: ["REPORT_VIEWER_WINDOW_DESCRIPTIONS_CLAUDE"], type: "path", scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "Claude binary for the window-description fallback (cswap routing only). Unset: the resolved claude binary.",
  },
  {
    key: "integrations.windowDescriptions.codexPath", env: "SCRIPTORIUM_WINDOW_DESCRIPTIONS_CODEX",
    aliases: ["REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX"], type: "path", scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY,
    doc: "Codex binary for window descriptions; set, it enables an isolated =1. Unset: the resolved codex binary.",
  },
  {
    key: "integrations.windowDescriptions.debounceMs", env: "SCRIPTORIUM_WINDOW_DESCRIPTIONS_DEBOUNCE_MS",
    aliases: ["REPORT_VIEWER_WINDOW_DESCRIPTIONS_DEBOUNCE_MS"], type: "ms", default: 4000, zeroMeans: "value",
    parse: wholeAtLeast(0), scope: "test", sources: ENV_OR_FILE,
    doc: "Settle debounce in ms before a window-description call; 0 means no wait. Unset: 4000.",
  },
  {
    key: "integrations.windowDescriptions.enabled", env: "SCRIPTORIUM_WINDOW_DESCRIPTIONS",
    aliases: ["REPORT_VIEWER_WINDOW_DESCRIPTIONS"], type: "bool", default: false, scope: "integration",
    sources: ENV_FILE_OR_SETTINGS, fileModes: PRIMARY_ONLY,
    doc: "Window hover descriptions from transcript digests via Codex (Claude fallback); isolated =1 needs _CODEX. Unset: off.",
  },

  // --- Host side effects -----------------------------------------------------------------------------------
  {
    key: "host.cursorHooks", env: "SCRIPTORIUM_CURSOR_HOOKS", aliases: ["REPORT_VIEWER_CURSOR_HOOKS"], type: "bool",
    default: false, scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Merges the app's Cursor CLI hooks into the user's hooks.json, only when ~/.cursor exists; unset: off.",
  },
  {
    key: "host.cursorHooksPath", env: "SCRIPTORIUM_CURSOR_HOOKS_PATH", aliases: ["REPORT_VIEWER_CURSOR_HOOKS_PATH"],
    type: "path", scope: "test", sources: ENV_OR_FILE,
    doc: "Target hooks.json for the Cursor hook merge (parent must exist); unset: ~/.cursor/hooks.json, off on isolated boots.",
  },
  {
    key: "host.leakKill", env: "SCRIPTORIUM_LEAK_KILL", aliases: ["REPORT_VIEWER_LEAK_KILL"], type: "bool",
    default: false, scope: "user", sources: ENV_FILE_OR_SETTINGS,
    doc: "Lets the leak sweep SIGKILL the runaway process tier; unset: the sweep only observes (cards).",
  },
  {
    key: "host.leakSweep", env: "SCRIPTORIUM_LEAK_SWEEP", aliases: ["REPORT_VIEWER_LEAK_SWEEP"], type: "bool",
    scope: "internal", sources: ENV_ONLY, isolation: true,
    doc: "Forces the leak monitor sweep on (1) or off (0); unset: on only for the primary instance (shell env only).",
  },
  {
    key: "host.sleepInhibitor", env: "SCRIPTORIUM_SLEEP_INHIBITOR", aliases: ["REPORT_VIEWER_SLEEP_INHIBITOR"],
    type: "enum", values: ["off", "ac", "display"], default: "off", parse: parseSleepInhibitor, scope: "user",
    sources: ENV_FILE_OR_SETTINGS,
    doc: "Keeps the host awake while an agent works: ac (on AC power) or display (screen too); live instance only. Unset: off.",
  },

  // --- The leak sweep --------------------------------------------------------------------------------------
  {
    key: "leak.cpuPct", env: "SCRIPTORIUM_LEAK_CPU_PCT", aliases: ["REPORT_VIEWER_LEAK_CPU_PCT"], type: "pct",
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "CPU percent at which a tty-less orphaned process becomes a runaway candidate; unset: leak monitor default 75.",
  },
  {
    key: "leak.killCpuPct", env: "SCRIPTORIUM_LEAK_KILL_CPU_PCT", aliases: ["REPORT_VIEWER_LEAK_KILL_CPU_PCT"],
    type: "pct", zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Sustained CPU percent for the leak monitor's auto-kill tier; 0 or unset: the leak monitor's own default, 90.",
  },
  {
    key: "leak.minAgeSec", env: "SCRIPTORIUM_LEAK_MIN_AGE_SEC", aliases: ["REPORT_VIEWER_LEAK_MIN_AGE_SEC"], type: "int",
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Age in seconds a foreign terminal daemon must reach before a leak check; unset: leak monitor default 1800.",
  },
  {
    key: "leak.scopeRoot", env: "SCRIPTORIUM_LEAK_SCOPE_ROOT", aliases: ["REPORT_VIEWER_LEAK_SCOPE_ROOT"], type: "path",
    scope: "test", sources: ENV_OR_FILE,
    doc: "Limits the leak monitor to terminal hosts whose state dir is under this root (probe seam); unset checks all.",
  },
  {
    key: "leak.sweepMs", env: "SCRIPTORIUM_LEAK_SWEEP_MS", aliases: ["REPORT_VIEWER_LEAK_SWEEP_MS"], type: "ms",
    min: 5000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Interval in ms between leak sweeps, at least 5000; 0 or unset: the leak monitor's own default, 300000 (5 min).",
  },

  // --- Notifications (core and OS push) --------------------------------------------------------------------
  {
    key: "notifications.degradedGraceMs", env: "SCRIPTORIUM_NOTIF_DEGRADED_GRACE_MS",
    aliases: ["REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS"], type: "ms", zeroMeans: "value", emptyMeans: "value",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Grace in ms before a degraded source or stalled widget mints a watchdog card; 0 = none; unset: store default 30000",
  },
  {
    key: "notifications.enabled", env: "SCRIPTORIUM_NOTIF", aliases: ["REPORT_VIEWER_NOTIF"], type: "bool", default: true,
    scope: "internal", sources: ENV_OR_FILE,
    doc: "Kill switch for the unified notification core (store, sources, OS push); 0 disables; unset: on.",
  },
  {
    key: "notifications.onlineCheck", env: "SCRIPTORIUM_NOTIF_ONLINE_CHECK",
    aliases: ["REPORT_VIEWER_NOTIF_ONLINE_CHECK"], type: "bool", default: true, scope: "test", sources: ENV_OR_FILE,
    doc: "Gates degrade evidence on the machine having a network; 0 pins it always online (probes); unset: on",
  },
  {
    key: "notifications.openDryRun", env: "SCRIPTORIUM_NOTIF_OPEN_DRYRUN", aliases: ["REPORT_VIEWER_NOTIF_OPEN_DRYRUN"],
    type: "bool", default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "Dry-runs /api/notifications/open: reports the browser-tab steer without running osascript; unset: off.",
  },
  {
    key: "notifications.os.bin", env: "SCRIPTORIUM_NOTIF_OS_BIN", aliases: ["REPORT_VIEWER_NOTIF_OS_BIN"], type: "path",
    scope: "internal", sources: ENV_OR_FILE,
    doc: "terminal-notifier binary for OS push; unset: the Homebrew copy in /opt/homebrew or /usr/local, else a PATH lookup.",
  },
  {
    key: "notifications.os.enabled", env: "SCRIPTORIUM_NOTIF_OS", aliases: ["REPORT_VIEWER_NOTIF_OS"], type: "bool",
    default: true, scope: "user", sources: ENV_OR_FILE,
    doc: "Fires native OS notifications; 0 skips the fire but still writes the NOTIF_OS_LOG record; unset: on.",
  },
  {
    key: "notifications.os.force", env: "SCRIPTORIUM_NOTIF_OS_FORCE", aliases: ["REPORT_VIEWER_NOTIF_OS_FORCE"],
    type: "enum", values: ["off", "fail", "degraded"], default: "off", scope: "test", sources: ENV_OR_FILE,
    doc: "Forces every OS notification fire's outcome without spawning: fail or degraded; unset: off (a real fire).",
  },
  {
    key: "notifications.os.log", env: "SCRIPTORIUM_NOTIF_OS_LOG", aliases: ["REPORT_VIEWER_NOTIF_OS_LOG"], type: "path",
    default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "File that gets one JSON line per OS notification fire (the probe record); unset: no log.",
  },
  {
    key: "notifications.os.sound", env: "SCRIPTORIUM_NOTIF_OS_SOUND", aliases: ["REPORT_VIEWER_NOTIF_OS_SOUND"],
    type: "string", default: "Glass", emptyMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "macOS sound name for OS notifications (\"default\" = the system alert; set empty = silent); unset: Glass.",
  },
  {
    key: "notifications.steerBundleId", env: "SCRIPTORIUM_STEER_BUNDLE_ID", aliases: ["REPORT_VIEWER_STEER_BUNDLE_ID"],
    type: "string", scope: "test", sources: ENV_OR_FILE,
    doc: "Forces the default browser's bundle id for tab steering (lowercased); unset: read from LaunchServices.",
  },
  {
    key: "notifications.test", env: "SCRIPTORIUM_NOTIF_TEST", aliases: ["REPORT_VIEWER_NOTIF_TEST"], type: "bool",
    default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: registers the notification test source and the _test routes (emit, Slack telemetry); unset: off.",
  },
  {
    key: "notifications.wakeSettleMs", env: "SCRIPTORIUM_NOTIF_WAKE_SETTLE_MS",
    aliases: ["REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS"], type: "ms", zeroMeans: "value", emptyMeans: "value", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Post-wake/boot window in ms that holds degrade evidence; 0 disarms the wake machinery; unset: store default 120000",
  },

  // --- Slack -----------------------------------------------------------------------------------------------
  {
    key: "slack.apiBase", env: "SCRIPTORIUM_SLACK_API_BASE", aliases: ["REPORT_VIEWER_SLACK_API_BASE"], type: "url",
    default: "https://slack.com", scope: "test", sources: ENV_OR_FILE,
    doc: "Slack Web API base URL (probes point it at a loopback mock); unset: https://slack.com",
  },
  {
    key: "slack.appToken", env: "SLACK_APP_TOKEN", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Slack app-level token (xapp) for Socket Mode; empty: no Socket Mode",
  },
  {
    key: "slack.debug", env: "SCRIPTORIUM_SLACK_DEBUG", aliases: ["REPORT_VIEWER_SLACK_DEBUG"], type: "bool",
    default: false, scope: "internal", sources: ENV_OR_FILE,
    doc: "Logs deferred Slack read-sync and follow-refresh failures to the console; unset: off",
  },
  {
    key: "slack.eventsSilentMs", env: "SCRIPTORIUM_SLACK_EVENTS_SILENT_MS",
    aliases: ["REPORT_VIEWER_SLACK_EVENTS_SILENT_MS"], type: "ms", default: 1_200_000, min: 0, zeroMeans: "value",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Event silence in ms on a healthy socket with REST-proved misses before the events-stopped card; 0 = off; unset: 20 min",
  },
  {
    key: "slack.follow.syncDelayMs", env: "SLACK_FOLLOW_SYNC_DELAY_MS", aliases: [], type: "ms", default: 30_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Delay after boot before follows saved without a Slack subscription get one, in ms; unset: 30000.",
  },
  {
    key: "slack.mcpUrl", env: "SCRIPTORIUM_SLACK_MCP_URL", aliases: ["REPORT_VIEWER_SLACK_MCP_URL"], type: "url",
    scope: "test", sources: ENV_OR_FILE,
    doc: "Slack MCP endpoint for search research (loopback fixtures only); unset: the official Slack MCP endpoint",
  },
  {
    key: "slack.notif.cacheTtlMs", env: "SLACK_NOTIF_CACHE_TTL_MS", aliases: [], type: "ms", default: 60_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "TTL of a successful Slack notification read in the source cache, in ms; unset: 60000.",
  },
  {
    key: "slack.notif.eventTargetDebounceMs", env: "SLACK_EVENT_TARGET_DEBOUNCE_MS", aliases: [], type: "ms", default: 75,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Debounce coalescing a socket-event burst before the exact-target card lane runs, in ms; unset: 75.",
  },
  {
    key: "slack.notif.fullRefreshMs", env: "SLACK_NOTIF_FULL_REFRESH_MS", aliases: [], type: "ms", default: 300_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max age of the last full Slack notification reconstruction before a broad re-read, in ms; unset: 300000.",
  },
  {
    key: "slack.notif.readTimeoutMs", env: "SLACK_NOTIF_READ_TIMEOUT_MS", aliases: [], type: "ms", default: 8000,
    min: 100, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Deadline for one whole Slack notification read (auth, list, fan-out), in ms, at least 100; unset: 8000.",
  },
  {
    key: "slack.notif.recoveryEnabled", env: "SCRIPTORIUM_SLACK_NOTIF_RECOVERY",
    aliases: ["REPORT_VIEWER_SLACK_NOTIF_RECOVERY"], type: "bool", default: true, scope: "test", sources: ENV_OR_FILE,
    doc: "Runs the Slack notification recovery floor/retry timer; 0 disables it (probe seam); unset: on",
  },
  {
    key: "slack.notif.recoveryTickMs", env: "SLACK_NOTIF_RECOVERY_TICK_MS", aliases: [], type: "ms", default: 5000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Cadence of the Slack notification recovery-floor timer, in ms; unset: 5000.",
  },
  {
    key: "slack.notif.retryBaseMs", env: "SLACK_NOTIF_RETRY_BASE_MS", aliases: [], type: "ms", default: 2000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Base of the exponential retry after a recoverable Slack notification read failure (capped 30s), in ms; unset: 2000.",
  },
  {
    key: "slack.notif.revalidateFloorMs", env: "SLACK_REVALIDATE_FLOOR_MS", aliases: [], type: "ms", default: 15_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Minimum interval between Slack notification read-state revalidations, in ms; unset: 15000.",
  },
  {
    key: "slack.notif.revalidateMs", env: "SLACK_NOTIF_REVALIDATE_MS", aliases: [], type: "ms", default: 60_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "How often the server re-checks the Slack cards it shows for reads on another device, in ms; unset: 60000.",
  },
  {
    key: "slack.notif.serverRefreshMs", env: "SLACK_NOTIF_SERVER_REFRESH_MS", aliases: [], type: "ms", default: 60_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Healthy-socket Slack notification rotation cadence (also the late-retry delay), in ms; unset: 60000.",
  },
  {
    key: "slack.notif.socketDownRefreshMs", env: "SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS", aliases: [], type: "ms",
    default: 10_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Slack notification REST catch-up cadence while the socket is down, in ms; unset: 10000.",
  },
  {
    key: "slack.pacer.backgroundTimeoutMs", env: "SCRIPTORIUM_SLACK_PACER_BACKGROUND_TIMEOUT_MS",
    aliases: ["REPORT_VIEWER_SLACK_PACER_BACKGROUND_TIMEOUT_MS"], type: "ms", default: 12_000, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max wait in ms for a background-lane pacer slot; a negative waits unbounded; unset: 12000",
  },
  {
    key: "slack.pacer.enabled", env: "SCRIPTORIUM_SLACK_PACER", aliases: ["REPORT_VIEWER_SLACK_PACER"], type: "bool",
    default: true, scope: "internal", sources: ENV_OR_FILE,
    doc: "Proactive Slack rate pacer shared by both Web API lanes; 0 disables it; unset: on",
  },
  {
    key: "slack.pacer.fast", env: "SCRIPTORIUM_SLACK_PACER_FAST", aliases: ["REPORT_VIEWER_SLACK_PACER_FAST"],
    type: "bool", scope: "test", sources: ENV_OR_FILE,
    doc: "Pacer pass-through (no pacing) for probes; unset: on when slack.apiBase is not https://slack.com (a mock), else off",
  },
  {
    key: "slack.pacer.interactiveTimeoutMs", env: "SCRIPTORIUM_SLACK_PACER_INTERACTIVE_TIMEOUT_MS",
    aliases: ["REPORT_VIEWER_SLACK_PACER_INTERACTIVE_TIMEOUT_MS"], type: "ms", default: 3500, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max wait in ms for an interactive-lane pacer slot; unset: 3500",
  },
  {
    key: "slack.relayToken", env: "SLACK_RELAY_TOKEN", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "The bearer token the Slack events relay checks; rides with SLACK_RELAY_URL",
  },
  {
    key: "slack.relayUrl", env: "SLACK_RELAY_URL", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "The Slack events relay's WebSocket URL; empty: events arrive over Socket Mode only",
  },
  {
    key: "slack.socket.connectionsOpenUrl", env: "SLACK_CONNECTIONS_OPEN_URL", aliases: [], type: "url",
    default: "https://slack.com/api/apps.connections.open", scope: "test", sources: ENV_OR_FILE,
    doc: "Socket Mode connections.open endpoint; a loopback URL keeps the app token on isolated instances; unset: slack.com.",
  },
  {
    key: "slack.socket.connectTimeoutMs", env: "SCRIPTORIUM_SLACK_CONNECT_TIMEOUT_MS",
    aliases: ["REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS"], type: "ms", default: 10_000, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Deadline in ms for apps.connections.open and for the Socket Mode websocket to open; unset: 10000",
  },
  {
    key: "slack.socket.deadMs", env: "SCRIPTORIUM_SLACK_DEAD_MS", aliases: ["REPORT_VIEWER_SLACK_DEAD_MS"], type: "ms",
    default: 45_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Total inbound silence in ms before the Socket Mode socket is declared dead; unset: 45000",
  },
  {
    key: "slack.socket.heartbeatMs", env: "SCRIPTORIUM_SLACK_HEARTBEAT_MS", aliases: ["REPORT_VIEWER_SLACK_HEARTBEAT_MS"],
    type: "ms", default: 25_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Socket Mode ping interval in ms for half-open detection; unset: 25000",
  },
  {
    key: "slack.socket.helloTimeoutMs", env: "SCRIPTORIUM_SLACK_HELLO_TIMEOUT_MS",
    aliases: ["REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS"], type: "ms", default: 8000, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Deadline in ms for Slack's hello frame after the Socket Mode socket opens; unset: 8000",
  },
  {
    key: "slack.socket.reconnectBaseMs", env: "SCRIPTORIUM_SLACK_RECONNECT_BASE_MS",
    aliases: ["REPORT_VIEWER_SLACK_RECONNECT_BASE_MS"], type: "ms", default: 1000, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Base delay in ms of the Socket Mode reconnect backoff; unset: 1000",
  },
  {
    key: "slack.socket.stableMs", env: "SCRIPTORIUM_SLACK_STABLE_MS", aliases: ["REPORT_VIEWER_SLACK_STABLE_MS"],
    type: "ms", default: 60_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Uptime in ms after which a Socket Mode connection counts as stable and its backoff resets; unset: 60000",
  },
  {
    key: "slack.telemetry.callWarn", env: "SCRIPTORIUM_SLACK_TELEMETRY_CALL_WARN",
    aliases: ["REPORT_VIEWER_SLACK_TELEMETRY_CALL_WARN"], type: "int", default: 40, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Slack calls in one telemetry scope that trigger a logged summary; unset: 40",
  },
  {
    key: "slack.telemetry.pacerWarnMs", env: "SCRIPTORIUM_SLACK_TELEMETRY_PACER_WARN_MS",
    aliases: ["REPORT_VIEWER_SLACK_TELEMETRY_PACER_WARN_MS"], type: "ms", default: 1000, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Pacer wait in ms in one telemetry scope that triggers a logged summary; unset: 1000",
  },
  {
    key: "slack.telemetry.slowMs", env: "SCRIPTORIUM_SLACK_TELEMETRY_SLOW_MS",
    aliases: ["REPORT_VIEWER_SLACK_TELEMETRY_SLOW_MS"], type: "ms", default: 2000, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Duration in ms of a Slack telemetry scope that triggers a logged summary; unset: 2000",
  },
  {
    key: "slack.userToken", env: "SLACK_API_TOKEN", aliases: ["SLACK_API_KEY"], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Slack user token (xoxp) for the Messages backend and notifications; empty: Slack off",
  },
  {
    key: "slack.wake.pollCap", env: "SCRIPTORIUM_SLACK_WAKE_POLL_CAP", aliases: ["REPORT_VIEWER_SLACK_WAKE_POLL_CAP"],
    type: "int", default: 2, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Slack wake watches probed per poll round (round-robin); unset: 2.",
  },
  {
    key: "slack.wake.pollConcurrency", env: "SCRIPTORIUM_SLACK_WAKE_POLL_CONCURRENCY",
    aliases: ["REPORT_VIEWER_SLACK_WAKE_POLL_CONCURRENCY"], type: "int", default: 4, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "Max parallel Slack reads in one wake probe batch (poll round or event rebaseline); unset: 4.",
  },
  {
    key: "slack.wake.pollIntervalMs", env: "SCRIPTORIUM_SLACK_WAKE_POLL_MS",
    aliases: ["REPORT_VIEWER_SLACK_WAKE_POLL_MS"], type: "ms", default: 60_000, zeroMeans: "default", scope: "tuning",
    sources: ENV_OR_FILE,
    doc: "Interval between Slack wake-watch poll rounds, in ms; unset: 60000.",
  },

  // --- Linear ----------------------------------------------------------------------------------------------
  {
    key: "linear.apiKey", env: "LINEAR_API_KEY", aliases: ["LINEAR_API_TOKEN"], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Linear personal API key; empty: Linear off",
  },
  {
    key: "linear.apiUrl", env: "SCRIPTORIUM_LINEAR_API_URL", aliases: ["REPORT_VIEWER_LINEAR_API_URL"], type: "url",
    parse: loopbackHttpUrl, scope: "test", sources: ENV_OR_FILE,
    doc: "Linear GraphQL endpoint for probes (loopback http(s) only, else invalid and ignored); unset: https://api.linear.app/graphql",
  },
  {
    key: "linear.inboxCacheTtlMs", env: "LINEAR_INBOX_CACHE_TTL_MS", aliases: [], type: "ms", default: 20_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Linear Inbox read cache TTL in ms; 0 or unset uses 20000.",
  },
  {
    key: "linear.inboxTest", env: "SCRIPTORIUM_LINEAR_INBOX_TEST", aliases: ["REPORT_VIEWER_LINEAR_INBOX_TEST"],
    type: "bool", default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "=1 serves Linear notifications from a probe fixture and mounts POST /api/linear/inbox/_test/set; off by default.",
  },
  {
    key: "linear.notifCacheTtlMs", env: "LINEAR_NOTIF_CACHE_TTL_MS", aliases: [], type: "ms", default: 12_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Linear notification source-cache TTL in ms; 0 or unset uses 12000.",
  },
  {
    key: "linear.planCacheTtlMs", env: "LINEAR_PLAN_CACHE_TTL_MS", aliases: [], type: "ms", default: 45_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Linear Plan (assigned-issue graph) cache TTL in ms; 0 or unset uses 45000.",
  },
  {
    key: "linear.planTest", env: "SCRIPTORIUM_LINEAR_PLAN_TEST", aliases: ["REPORT_VIEWER_LINEAR_PLAN_TEST"],
    type: "bool", default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "=1 serves Linear Plan issues and emoji from probe fixtures and mounts /api/linear/plan/_test/*; off by default.",
  },
  {
    key: "linear.workspace", env: "LINEAR_WORKSPACE", aliases: [], type: "string",
    scope: "integration", sources: ENV_OR_FILE,
    doc: "Linear workspace URL slug for the inbox link and issue links built from a bare ticket ID; unset uses the API's org urlKey.",
  },

  // --- Gmail and Google Calendar ---------------------------------------------------------------------------
  {
    key: "google.clientId", env: "GMAIL_OAUTH_CLIENT_ID", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Google OAuth client id for Gmail and Calendar",
  },
  {
    key: "google.clientSecret", env: "GMAIL_OAUTH_CLIENT_SECRET", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Google OAuth client secret for Gmail and Calendar",
  },
  {
    key: "google.gcal.apiBase", env: "SCRIPTORIUM_GCAL_API_BASE", aliases: ["REPORT_VIEWER_GCAL_API_BASE"], type: "url",
    default: "https://www.googleapis.com", scope: "test", sources: ENV_OR_FILE,
    doc: "Base URL for the Google Calendar API (probe seam); unset uses the public Google API host.",
  },
  {
    key: "google.gcal.eventsCacheTtlMs", env: "GCAL_EVENTS_CACHE_TTL_MS", aliases: [], type: "ms", default: 60_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Calendar events cache TTL in ms for each served day; 0 or unset uses 60000.",
  },
  {
    key: "google.gmail.apiBase", env: "SCRIPTORIUM_GMAIL_API_BASE", aliases: ["REPORT_VIEWER_GMAIL_API_BASE"],
    type: "url", default: "https://gmail.googleapis.com", scope: "test", sources: ENV_OR_FILE,
    doc: "Base URL for the Gmail API (probe seam); unset uses the public Gmail API host.",
  },
  {
    key: "google.gmail.notifCacheTtlMs", env: "GMAIL_NOTIF_CACHE_TTL_MS", aliases: [], type: "ms", default: 12_000,
    zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Gmail notification source-cache TTL in ms; 0 or unset uses 12000.",
  },
  {
    key: "google.gmail.notifQuery", env: "GMAIL_NOTIF_QUERY", aliases: [], type: "string", default: "in:inbox is:unread",
    scope: "integration", sources: ENV_OR_FILE,
    doc: "Gmail search query that defines the unread notification set; unset uses \"in:inbox is:unread\".",
  },
  {
    key: "google.gmail.openDryRun", env: "SCRIPTORIUM_GMAIL_OPEN_DRYRUN", aliases: ["REPORT_VIEWER_GMAIL_OPEN_DRYRUN"],
    type: "bool", default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "Dry-runs /api/gmail/open: reports the Gmail tab steer without running osascript; unset: off.",
  },
  {
    key: "google.gmail.openNative", env: "SCRIPTORIUM_GMAIL_OPEN_NATIVE", aliases: ["REPORT_VIEWER_GMAIL_OPEN_NATIVE"],
    type: "bool", default: true, scope: "integration", sources: ENV_OR_FILE,
    doc: "On macOS, a Gmail click focuses the open Gmail tab of a Chrome-family default browser; 0 lets the page open a tab.",
  },
  {
    key: "google.gmail.tokenBase", env: "SCRIPTORIUM_GMAIL_TOKEN_BASE", aliases: ["REPORT_VIEWER_GMAIL_TOKEN_BASE"],
    type: "url", default: "https://oauth2.googleapis.com", scope: "test", sources: ENV_OR_FILE,
    doc: "Base URL for the Google OAuth token endpoint (probe seam); unset uses the public OAuth host.",
  },

  // --- Anthropic usage -------------------------------------------------------------------------------------
  {
    key: "anthropic.adminKey", env: "ANTHROPIC_ADMIN_KEY", aliases: [], type: "secret", scope: "integration",
    sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "Anthropic admin API key for the usage widget's cost read; empty: no cost row",
  },
  {
    key: "anthropic.costWorkspaceId", env: "ANTHROPIC_COST_WORKSPACE_ID", aliases: [], type: "secret",
    scope: "integration", sources: ENV_OR_FILE, fileModes: PRIMARY_ONLY, secret: true,
    doc: "The Anthropic workspace whose cost the usage widget reads",
  },

  // --- The usage widget ------------------------------------------------------------------------------------
  {
    key: "usage.codex.liveTtlMs", env: "SCRIPTORIUM_CODEX_LIVE_TTL_MS", aliases: ["REPORT_VIEWER_CODEX_LIVE_TTL_MS"],
    type: "ms", default: 1_800_000, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Minimum ms between live Codex app-server usage reads and credit fetches (attempts); unset 1800000 (30 min).",
  },
  {
    key: "usage.codex.rolloutTrustMs", env: "SCRIPTORIUM_CODEX_ROLLOUT_TRUST_MS",
    aliases: ["REPORT_VIEWER_CODEX_ROLLOUT_TRUST_MS"], type: "ms", default: 600_000, zeroMeans: "default",
    scope: "tuning", sources: ENV_OR_FILE,
    doc: "How long in ms a Codex rollout rate-limit snapshot counts as current usage; unset 600000 (10 min).",
  },
  {
    key: "usage.costApiBase", env: "SCRIPTORIUM_COST_API_BASE", aliases: ["REPORT_VIEWER_COST_API_BASE"], type: "url",
    default: "https://api.anthropic.com", scope: "test", sources: ENV_OR_FILE,
    doc: "Base URL for the Claude Admin cost-report API (probe seam); unset uses the public API host.",
  },

  // --- The Requests console --------------------------------------------------------------------------------
  {
    key: "requests.autocompactPct", env: "SCRIPTORIUM_AUTOCOMPACT_PCT", aliases: ["REPORT_VIEWER_AUTOCOMPACT_PCT"],
    type: "pct", zeroMeans: "value", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Context-window percent at which Requests agents auto-compact; unset: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, else 80.",
  },
  {
    key: "requests.maxMergeRetries", env: "SCRIPTORIUM_MAX_MERGE_RETRIES", aliases: ["REPORT_VIEWER_MAX_MERGE_RETRIES"],
    type: "int", default: 2, min: 0, zeroMeans: "value", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Automatic re-runs of a request whose merge failed before it is marked failed; 0 disables retries; unset: 2.",
  },
  {
    key: "requests.maxRuns", env: "SCRIPTORIUM_MAX_RUNS", aliases: ["REPORT_VIEWER_MAX_RUNS"], type: "int", default: 7,
    min: 1, zeroMeans: "default", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Maximum concurrent Requests agent runs (merges stay serialized); unset or 0: 7.",
  },
  {
    key: "requests.reapIdleMs", env: "SCRIPTORIUM_REQUESTS_REAP_IDLE_MS",
    aliases: ["REPORT_VIEWER_REQUESTS_REAP_IDLE_MS"], type: "ms", default: 1_500_000, min: 0, zeroMeans: "value",
    emptyMeans: "value", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Silence in ms before a running request no live run owns is reaped as dead; unset: 1500000 (the 25-min run cap).",
  },
  {
    key: "requests.reapIntervalMs", env: "SCRIPTORIUM_REQUESTS_REAP_MS", aliases: ["REPORT_VIEWER_REQUESTS_REAP_MS"],
    type: "ms", default: 180_000, min: 0, zeroMeans: "value", emptyMeans: "value", scope: "tuning", sources: ENV_OR_FILE,
    doc: "Interval in ms of the sweep that reaps orphaned running requests; 0 disables; unset: 180000 (3 min).",
  },
  {
    key: "requests.runLogDays", env: "SCRIPTORIUM_REQUEST_RUNLOG_DAYS",
    aliases: ["REPORT_VIEWER_REQUEST_RUNLOG_DAYS"], type: "int", default: 30, legacyDefault: 0, min: 0, max: 3650,
    zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "Retention deletes the run logs of a merged, followed-up, failed or complete request last updated more than this many days ago; 0: off. Unset: 30 (0 on an install from before 5.13).",
  },
  {
    key: "requests.runLogMaxBytes", env: "SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES",
    aliases: ["REPORT_VIEWER_REQUEST_RUNLOG_MAX_BYTES"], type: "bytes", default: 8_388_608, legacyDefault: 0,
    zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "A Requests run log at this many bytes moves to <run>.log.1 (replacing the older one) and a fresh log starts, so a run keeps at most twice this; 0: no cap. Unset: 8 MiB (0 on an install from before 5.13).",
  },
  {
    key: "requests.testSeam", env: "SCRIPTORIUM_REQUESTS_TEST", aliases: ["REPORT_VIEWER_REQUESTS_TEST"], type: "bool",
    default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: mounts GET /api/requests/_test/boot-id and /_test/run-log-limits while the Requests console is on; unset: off",
  },

  // --- Reviews ---------------------------------------------------------------------------------------------
  {
    key: "reviews.githubLoginSuffix", env: "SCRIPTORIUM_GITHUB_LOGIN_SUFFIX",
    aliases: ["REPORT_VIEWER_GITHUB_LOGIN_SUFFIX"], type: "string", default: "", scope: "user", sources: ENV_OR_FILE,
    doc: "A suffix Reviews strips from GitHub logins in author names (an org's managed-user suffix); unset: none",
  },
  {
    key: "reviews.testHibernateMs", env: "SCRIPTORIUM_TEST_REVIEW_HIBERNATE_MS",
    aliases: ["REPORT_VIEWER_TEST_REVIEW_HIBERNATE_MS"], type: "ms", zeroMeans: "value", parse: wholeRaisedTo(200),
    scope: "test", sources: ENV_OR_FILE,
    doc: "Quiet ms before a done PR's review session hibernates; sweep runs every max(100, ms/4). Unset: 30 min, 60 s sweep.",
  },

  // --- WAKE tasks ------------------------------------------------------------------------------------------
  {
    key: "tasks.dayStartHour", env: "SCRIPTORIUM_DAY_START_HOUR", aliases: ["REPORT_VIEWER_DAY_START_HOUR"], type: "int",
    default: 0, min: 0, max: 23, zeroMeans: "value", scope: "user", sources: ENV_OR_FILE,
    doc: "The hour a WAKE \"day\" starts, 0-23: a bare `d` (4d) rounds down to it; served as /api/config.dayStartHour. Unset: 0 (midnight).",
  },
  {
    key: "tasks.wakeNotifyQuietMs", env: "SCRIPTORIUM_WAKE_NOTIFY_QUIET_MS",
    aliases: ["REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS"], type: "ms", default: 30_000, zeroMeans: "value",
    parse: wholeAtLeast(0), scope: "test", sources: ENV_OR_FILE,
    doc: "Boot quiet window before wake cards push, in ms (honored only under TASKS_TEST); unset: 30000.",
  },

  // --- Probe seams that belong to no feature ---------------------------------------------------------------
  {
    key: "test.agentBootReconcileDelayMs", env: "SCRIPTORIUM_TEST_AGENT_BOOT_RECONCILE_DELAY_MS",
    aliases: ["REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS"], type: "ms", default: 0, min: 0, zeroMeans: "default",
    scope: "test", sources: ENV_OR_FILE,
    doc: "Probe hold in ms keeping the agent boot-reconcile barrier pending after the scan (TASKS_TEST only); unset: 0.",
  },
  {
    key: "test.assetSalt", env: "SCRIPTORIUM_TEST_ASSET_SALT", aliases: ["REPORT_VIEWER_TEST_ASSET_SALT"],
    type: "string", scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: mixed into /api/config assetVersion, so a restart with a new value reads as new page code (probe mode off the default state dir only; 5.9). Unset: nothing mixed in.",
  },
  // npm run update's probe seams (5.10c): scripts/update.sh reads them (both
  // spellings, never .env.local), not the server; rows so they are shell-only
  // names (probe-config-env polices .env.local by them, 2.3c) and known to
  // config-gen --precheck.
  {
    key: "test.updateNpm", env: "SCRIPTORIUM_UPDATE_NPM", aliases: ["REPORT_VIEWER_UPDATE_NPM"],
    type: "string", scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: the command scripts/update.sh runs for npm (split on whitespace; ci or rebuild appended; probe-update's fake); read by the script only. Unset: npm.",
  },
  {
    key: "test.updateRestart", env: "SCRIPTORIUM_UPDATE_RESTART", aliases: ["REPORT_VIEWER_UPDATE_RESTART"],
    type: "string", scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: the command scripts/update.sh runs for scripts/service.sh (split on whitespace; restart --label <label> appended; required in probe mode); read by the script only. Unset: scripts/service.sh.",
  },
  {
    key: "test.chromePath", env: "CHROME_PATH", aliases: [], type: "path",
    default: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", scope: "test", sources: ENV_OR_FILE,
    doc: "Chrome binary the headless browser probes launch; unset: the standard macOS Google Chrome binary.",
  },
  {
    key: "test.crashAfterSpoolTask", env: "SCRIPTORIUM_TEST_CRASH_AFTER_SPOOL_TASK",
    aliases: ["REPORT_VIEWER_TEST_CRASH_AFTER_SPOOL_TASK"], type: "bool", default: false, scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe seam: SIGKILLs the server after the boot spool replay persists a task (needs TASKS_TEST); unset: off.",
  },
  {
    key: "test.crashSignalAfterCommit", env: "SCRIPTORIUM_TEST_CRASH_SIGNAL_AFTER_COMMIT",
    aliases: ["REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_COMMIT"], type: "bool", default: false, scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe seam: SIGKILLs the server in /signal after commit, before the ACK (needs TASKS_TEST + a body flag); unset: off.",
  },
  {
    key: "test.crashSignalAfterSemantic", env: "SCRIPTORIUM_TEST_CRASH_SIGNAL_AFTER_SEMANTIC",
    aliases: ["REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_SEMANTIC"], type: "bool", default: false, scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe seam: SIGKILLs the server in /signal after semantic save, pre-cursor commit (TASKS_TEST + body flag); unset: off.",
  },
  {
    key: "test.crashSignalBeforeCommit", env: "SCRIPTORIUM_TEST_CRASH_SIGNAL_BEFORE_COMMIT",
    aliases: ["REPORT_VIEWER_TEST_CRASH_SIGNAL_BEFORE_COMMIT"], type: "bool", default: false, scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe seam: SIGKILLs the server in /signal before any state commits (needs TASKS_TEST + a body flag); unset: off.",
  },
  {
    key: "test.detachGraceMs", env: "SCRIPTORIUM_DETACH_GRACE_MS", aliases: ["REPORT_VIEWER_DETACH_GRACE_MS"], type: "ms",
    min: 0, zeroMeans: "value", scope: "test", sources: ENV_OR_FILE,
    doc: "Not read (detach-on-hide was removed); probe-lib still pins it as defense in depth",
  },
  {
    key: "test.devSlackSocket", env: "SCRIPTORIUM_DEV_SLACK_SOCKET", aliases: ["REPORT_VIEWER_DEV_SLACK_SOCKET"],
    type: "bool", default: false, scope: "test", sources: ENV_ONLY,
    doc: "1: scripts/dev.sh opts a dev server into real upstreams (it sets DEV_ALLOW_UPSTREAM); the server ignores it",
  },
  {
    key: "test.dtachProbeDelayMs", env: "SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS",
    aliases: ["REPORT_VIEWER_TEST_DTACH_PROBE_DELAY_MS"], type: "ms", default: 0,
    min: 0, zeroMeans: "default", scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: holds a legacy dtach liveness probe's result this many ms (probe mode only); unset: 0.",
  },
  {
    key: "test.seedThrowId", env: "SCRIPTORIUM_TEST_SEED_THROW_ID", aliases: ["REPORT_VIEWER_TEST_SEED_THROW_ID"],
    type: "string", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "Terminal id whose mirror disk seed throws, leaving a raw-replay mirror (probe-lazy-seed). Unset: none.",
  },
  {
    key: "test.shutdownHoldMs", env: "SCRIPTORIUM_TEST_SHUTDOWN_HOLD_MS",
    aliases: ["REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS"], type: "ms", default: 0, min: 0, zeroMeans: "default", scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe seam: holds shutdown this many ms with only its fences up before teardown; unset: 0 (no hold).",
  },
  {
    key: "test.processSeams", env: "SCRIPTORIUM_TEST_PROCESS_SEAMS", aliases: ["REPORT_VIEWER_TEST_PROCESS_SEAMS"],
    type: "bool", default: false, scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: on a probe instance, mounts POST /api/_test/process/reject and /invariant (the error policy); process env only.",
  },
  {
    key: "test.processBootReject", env: "SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT", aliases: ["REPORT_VIEWER_TEST_PROCESS_BOOT_REJECT"],
    type: "bool", default: false, scope: "test", sources: ENV_ONLY,
    doc: "Probe seam: with TEST_PROCESS_SEAMS on a probe instance, leaves a rejection unhandled during module load (a failed boot); process env only.",
  },
  {
    key: "test.spliceHoldId", env: "SCRIPTORIUM_TEST_SPLICE_HOLD_ID", aliases: ["REPORT_VIEWER_TEST_SPLICE_HOLD_ID"],
    type: "string", default: "", scope: "test", sources: ENV_OR_FILE,
    doc: "Terminal id whose splice is held TEST_SPLICE_HOLD_MS after HISTORY; honored only with TASKS_TEST=1. Unset: none.",
  },
  {
    key: "test.spliceHoldMs", env: "SCRIPTORIUM_TEST_SPLICE_HOLD_MS", aliases: ["REPORT_VIEWER_TEST_SPLICE_HOLD_MS"],
    type: "ms", default: 0, min: 0, zeroMeans: "default", scope: "test", sources: ENV_OR_FILE,
    doc: "How long in ms the TEST_SPLICE_HOLD_ID splice is held (TASKS_TEST only). Unset or 0: no hold.",
  },
  {
    key: "test.tasks", env: "SCRIPTORIUM_TASKS_TEST", aliases: ["REPORT_VIEWER_TASKS_TEST"], type: "bool", default: false,
    scope: "test", sources: ENV_OR_FILE,
    doc: "Probe seam: runs the task store, exposes /api/tasks/_test/* and arms the TASKS_TEST-gated crash/hold seams; unset: off.",
  },
  {
    key: "test.terminalCreateHoldMs", env: "SCRIPTORIUM_TEST_CREATE_HOLD_MS",
    aliases: ["REPORT_VIEWER_TEST_CREATE_HOLD_MS"], type: "ms", default: 0, min: 0, zeroMeans: "default", scope: "test",
    sources: ENV_OR_FILE,
    doc: "Probe hold in ms between a ptyhost create's attach and its registration (shutdown race); unset: 0 (no hold).",
  },
  {
    key: "test.workspaces", env: "SCRIPTORIUM_WORKSPACES_TEST", aliases: ["REPORT_VIEWER_WORKSPACES_TEST"], type: "bool",
    default: false, scope: "test", sources: ENV_OR_FILE,
    doc: "Exposes the /api/workspaces/_test/* routes; unset: off.",
  },

  // --- A coverage run (scripts/coverage.sh, 5.6): Node's own name, never read by the server ----------------
  {
    key: "test.nodeV8Coverage", env: "NODE_V8_COVERAGE", aliases: [], type: "path", scope: "test", sources: ENV_ONLY,
    passTo: ["server-boot"],
    doc: "Node writes V8 coverage into this dir (npm run coverage); stripped from shells, agents, tools and git, kept for a server this one boots; unset: no coverage.",
  },

  // --- External: owned by the OS (never stripped from a child) ---------------------------------------------
  {
    key: "os.home", env: "HOME", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The user's home directory",
  },
  {
    key: "os.lang", env: "LANG", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The locale",
  },
  {
    key: "os.lcAll", env: "LC_ALL", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The locale override for every category",
  },
  {
    key: "os.lcCtype", env: "LC_CTYPE", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE,
    external: true,
    doc: "The character-type locale",
  },
  {
    key: "os.logname", env: "LOGNAME", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE,
    external: true,
    doc: "The login name (POSIX spelling)",
  },
  {
    key: "os.noColor", env: "NO_COLOR", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE,
    external: true,
    doc: "Set: tools print no color (terminals drop it)",
  },
  {
    key: "os.path", env: "PATH", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The command search path",
  },
  {
    key: "os.shell", env: "SHELL", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The user's login shell",
  },
  {
    key: "os.tmpdir", env: "TMPDIR", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The per-user temp dir",
  },
  {
    key: "os.user", env: "USER", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "The login name",
  },
  {
    key: "os.xdgStateHome", env: "XDG_STATE_HOME", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE,
    external: true,
    doc: "XDG state dir (Linux state-dir default); a relative value is ignored",
  },
  {
    key: "os.zdotdir", env: "ZDOTDIR", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "zsh's startup-file dir (the app points shells at its generated one)",
  },

  // --- External: owned by the agent CLIs (never stripped from a child) -------------------------------------
  {
    key: "tools.claudeAutocompactPctOverride", env: "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", aliases: [], type: "string",
    scope: "internal", sources: ENV_OR_FILE, external: true,
    doc: "Claude Code's auto-compact threshold (percent)",
  },
  {
    key: "tools.claudeCode", env: "CLAUDECODE", aliases: [], type: "string", scope: "internal", sources: ENV_OR_FILE,
    external: true,
    doc: "Set by Claude Code in its children (the claude shim's nesting guard)",
  },
  {
    key: "tools.claudeConfigDir", env: "CLAUDE_CONFIG_DIR", aliases: [], type: "path", scope: "internal",
    sources: ENV_OR_FILE, external: true, passTo: ["tool"],
    doc: "Claude Code's config dir; unset: ~/.claude",
  },
  {
    key: "tools.claudeSecureStorageConfigDir", env: "CLAUDE_SECURESTORAGE_CONFIG_DIR", aliases: [], type: "path",
    scope: "internal", sources: ENV_OR_FILE, external: true, passTo: ["tool"],
    doc: "Claude Code's credential storage dir",
  },
  {
    key: "tools.codexHome", env: "CODEX_HOME", aliases: [], type: "path", scope: "internal", sources: ENV_OR_FILE,
    external: true, passTo: ["tool"],
    doc: "Codex's config and transcript dir; unset: ~/.codex",
  },
  {
    key: "tools.codexSqliteHome", env: "CODEX_SQLITE_HOME", aliases: [], type: "path", scope: "internal",
    sources: ENV_OR_FILE, external: true, passTo: ["tool"],
    doc: "Codex's state database dir; unset: CODEX_HOME",
  },

  // --- Wire names: exported to shells and agent helpers, never read by the loader --------------------------
  {
    key: "wire.agentInvocationToken", env: "REPORT_VIEWER_AGENT_INVOCATION_TOKEN", aliases: [], type: "secret",
    scope: "internal", secret: true, wire: true,
    doc: "Per-command invocation token the shell's preexec mints (recovery mints one too); agent hooks and the account broker send it back",
  },
  {
    key: "wire.agentLaunchCwd", env: "REPORT_VIEWER_AGENT_LAUNCH_CWD", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The real cwd a launch descriptor was written for",
  },
  {
    key: "wire.agentLaunchFile", env: "REPORT_VIEWER_AGENT_LAUNCH_FILE", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The one-shot agent launch descriptor",
  },
  {
    key: "wire.agentLaunchHelper", env: "REPORT_VIEWER_AGENT_LAUNCH_HELPER", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "agent-launch.js, which claims a launch descriptor",
  },
  {
    key: "wire.agentLaunchId", env: "REPORT_VIEWER_AGENT_LAUNCH_ID", aliases: [], type: "string", scope: "internal",
    wire: true,
    doc: "The terminal id a launch descriptor belongs to",
  },
  {
    key: "wire.agentLaunchNode", env: "REPORT_VIEWER_AGENT_LAUNCH_NODE", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The node binary that runs the launch helper",
  },
  {
    key: "wire.agentLaunchProvider", env: "REPORT_VIEWER_AGENT_LAUNCH_PROVIDER", aliases: [], type: "string",
    scope: "internal", wire: true,
    doc: "The bare provider word of a launch (codex, claude, agent)",
  },
  {
    key: "wire.agentResumeCommand", env: "REPORT_VIEWER_AGENT_RESUME_COMMAND", aliases: [], type: "string",
    scope: "internal", wire: true,
    doc: "The agent resume command a recovered shell runs",
  },
  {
    key: "wire.agentResumeCwd", env: "REPORT_VIEWER_AGENT_RESUME_CWD", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The dir the recovered agent resumes in",
  },
  {
    key: "wire.agentResumeNotice", env: "REPORT_VIEWER_AGENT_RESUME_NOTICE", aliases: [], type: "string",
    scope: "internal", wire: true,
    doc: "The one-line notice a recovered shell prints",
  },
  {
    key: "wire.apiTokenHeader", env: "SCRIPTORIUM_API_TOKEN_HEADER", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "STATE_DIR/api-token.header, which the shims pass to curl as -H @<file>",
  },
  {
    key: "wire.binDir", env: "REPORT_VIEWER_BIN_DIR", aliases: [], type: "path", scope: "internal", wire: true,
    doc: "The generated shims dir, exported to every shell",
  },
  {
    key: "wire.claudeAccountsUrl", env: "REPORT_VIEWER_CLAUDE_ACCOUNTS_URL", aliases: [], type: "url", scope: "internal",
    wire: true,
    doc: "The terminal's cswap account route, set by the cswap-accounts plugin while on (unset or empty: routing off)",
  },
  {
    key: "wire.claudeSessionGeneration", env: "REPORT_VIEWER_CLAUDE_SESSION_GENERATION", aliases: [], type: "string",
    scope: "internal", wire: true,
    doc: "The session runner's account generation",
  },
  {
    key: "wire.claudeSessionHook", env: "REPORT_VIEWER_CLAUDE_SESSION_HOOK", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "claude-session-hook.js, for the Claude hooks",
  },
  {
    key: "wire.claudeSessionRunner", env: "REPORT_VIEWER_CLAUDE_SESSION_RUNNER", aliases: [], type: "path",
    scope: "internal", wire: true,
    doc: "claude-session-runner.js, for the claude shim",
  },
  {
    key: "wire.claudeSessionSecret", env: "REPORT_VIEWER_CLAUDE_SESSION_SECRET", aliases: [], type: "secret",
    scope: "internal", secret: true, wire: true,
    doc: "The session runner's per-run secret, for its Claude hooks",
  },
  {
    key: "wire.claudeSessionSocket", env: "REPORT_VIEWER_CLAUDE_SESSION_SOCKET", aliases: [], type: "path",
    scope: "internal", wire: true,
    doc: "The session runner's socket, for its Claude hooks",
  },
  {
    key: "wire.claudeSettings", env: "REPORT_VIEWER_CLAUDE_SETTINGS", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The generated Claude hooks settings file",
  },
  {
    key: "wire.cursorPlugin", env: "REPORT_VIEWER_CURSOR_PLUGIN", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "The Cursor plugin dir; exported only, never read back as input",
  },
  {
    key: "wire.node", env: "REPORT_VIEWER_NODE", aliases: [], type: "path", scope: "internal", wire: true,
    doc: "The server's node binary, for the shims' helpers",
  },
  {
    key: "wire.replayed", env: "REPORT_VIEWER_REPLAYED", aliases: [], type: "string", scope: "internal", wire: true,
    doc: "1 when the shell starts over a replayed transcript, else 0",
  },
  {
    key: "wire.signalSpoolDir", env: "REPORT_VIEWER_SIGNAL_SPOOL_DIR", aliases: [], type: "path", scope: "internal",
    wire: true,
    doc: "Where the outcome hooks journal an in-flight signal",
  },
  {
    key: "wire.signalUrl", env: "REPORT_VIEWER_SIGNAL_URL", aliases: [], type: "url", scope: "internal", wire: true,
    doc: "Where the agents' hooks post their turn state",
  },

  // --- Removed names: setting one prints its reason --------------------------------------------------------
  {
    key: "removed.dtach", env: "SCRIPTORIUM_DTACH", aliases: ["REPORT_VIEWER_DTACH"],
    removed: "ignored: dtach hosting was removed (phase 4 increment 4.14)",
    doc: undefined,
  },
  {
    key: "removed.ptyhost", env: "SCRIPTORIUM_PTYHOST", aliases: ["REPORT_VIEWER_PTYHOST"],
    removed: "ignored: dtach hosting was removed (phase 4 increment 4.14); every terminal is a ptyhost daemon",
    doc: undefined,
  },
  {
    key: "removed.allowLiveSlack", env: "SCRIPTORIUM_ALLOW_LIVE_SLACK", aliases: ["REPORT_VIEWER_ALLOW_LIVE_SLACK"],
    removed: "isolation is structural now; on a dev instance use SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 and Connect in that instance",
    doc: undefined,
  },
  {
    key: "removed.doordash", env: "SCRIPTORIUM_DOORDASH", aliases: ["REPORT_VIEWER_DOORDASH"],
    removed: "the DoorDash widget was deleted (phase 1 increment 1.8)",
    doc: undefined,
  },
  {
    key: "removed.doordashFixture", env: "SCRIPTORIUM_DOORDASH_FIXTURE", aliases: ["REPORT_VIEWER_DOORDASH_FIXTURE"],
    removed: "the DoorDash widget was deleted (phase 1 increment 1.8)",
    doc: undefined,
  },
  {
    key: "removed.doordashProfile", env: "SCRIPTORIUM_DOORDASH_PROFILE", aliases: ["REPORT_VIEWER_DOORDASH_PROFILE"],
    removed: "the DoorDash widget was deleted (phase 1 increment 1.8)",
    doc: undefined,
  },
  {
    key: "removed.envLocalFile", env: "SCRIPTORIUM_ENV_LOCAL_FILE", aliases: ["REPORT_VIEWER_ENV_LOCAL_FILE"],
    removed: "Connect writes STATE_DIR/secrets.json (phase 2 increment 2.6b)",
    doc: undefined,
  },
  {
    key: "removed.slackEnvFile", env: "SCRIPTORIUM_SLACK_ENV_FILE", aliases: ["REPORT_VIEWER_SLACK_ENV_FILE"],
    removed: "Connect writes STATE_DIR/secrets.json (phase 2 increment 2.6b)",
    doc: undefined,
  },
  {
    key: "removed.workspaces", env: "SCRIPTORIUM_WORKSPACES", aliases: ["REPORT_VIEWER_WORKSPACES"],
    removed: "the workspaces kill switch was removed in 2026-09; workspaces are always on",
    doc: undefined,
  },
];

// Frozen, arrays included: a consumer can never edit the schema at runtime.
export const SCHEMA = Object.freeze(ROWS.map((row) => Object.freeze(Object.fromEntries(
  Object.entries(row).map(([field, value]) => [field, Array.isArray(value) ? Object.freeze([...value]) : value]),
))));
