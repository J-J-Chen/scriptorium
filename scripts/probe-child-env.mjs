// Unit probe for config/child-env.js (phase 2 increment 2.4a): the one
// schema-derived env every spawn that passes an env builds. Pins, for every
// purpose: no credential (any spelling, and an unknown SCRIPTORIUM_*), no app
// knob from the launch env (unprefixed or prefixed), the wire overrides, the
// always-passed names, terminal.passEnv (an env-file-only name passes when
// listed; a credential listed is skipped with an `invalid` diagnostic, also
// through a real config.js import), passTo rows, npm residue, `self` ===
// rawEnv(), and the rule per schema row (what config-gen --child-env-diff
// states). Statically: every childEnv call site names its expected purpose, both
// terminal hosts share terminalEnv, and neither ptyhost.js's nor
// child-env.js's import graph reaches config.js (the daemon would load
// .env.local into every shell). No server boot; in probe-unit.sh.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALWAYS_PASS, CHILD_ENV_PURPOSES, childEnv, childEnvNames, passEnvDiagnostics, scrubNpmPath,
} from "../config/child-env.js";
import { rawEnv } from "../config/env.js";
import { isPrefixedName, rowSpellings } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { credentialSpellings } from "../config/secrets.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPAWNING = CHILD_ENV_PURPOSES.filter((purpose) => purpose !== "self");
const CREDENTIALS = credentialSpellings(SCHEMA);
const WIRE = {
  REPORT_VIEWER_SIGNAL_URL: "http://127.0.0.1:4999/api/terminals/t-fixture/signal",
  SCRIPTORIUM_API_TOKEN_HEADER: "/tmp/fixture/api-token.header",
  PATH: "/fixture/bin:/usr/bin:/bin",
};
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

// The launch env a service plist could hand the server: the OS names, an
// external tool dir, app knobs under both kinds of name, every credential
// spelling, a prefixed name no row claims and a name nothing claims.
function launchEnv() {
  const env = {
    HOME: "/Users/fixture", SHELL: "/bin/zsh", USER: "fixture", LOGNAME: "fixture", TMPDIR: "/tmp/fixture/",
    PATH: "/usr/bin:/bin", CODEX_HOME: "/Users/fixture/.codex-alt", CLAUDE_CONFIG_DIR: "/Users/fixture/.claude-alt",
    LANG: "en_US.UTF-8", XDG_STATE_HOME: "/Users/fixture/.state",
    PORT: "3777", REPORTS_DIR: "/Users/fixture/reports",
    REPORT_VIEWER_CODEX_MODEL: "fixture-model", SCRIPTORIUM_MODE: "primary",
    SCRIPTORIUM_NOT_A_ROW: "x", REPORT_VIEWER_ALSO_NOT_A_ROW: "y",
    FIXTURE_UNCLAIMED: "kept",
  };
  for (const name of CREDENTIALS) env[name] = `fixture-${name.toLowerCase()}`;
  return env;
}

// --- 1. every spawning purpose: the strip rule, the wire, the always-passed --
for (const purpose of SPAWNING) {
  const env = launchEnv();
  const out = childEnv({ ...WIRE }, { purpose, env, fileEnv: {}, settingsEnv: {}, passEnv: [] });
  check(`${purpose}: no credential spelling survives`, CREDENTIALS.every((name) => !(name in out)),
    CREDENTIALS.filter((name) => name in out).join(","));
  check(`${purpose}: no REPORT_VIEWER_*/SCRIPTORIUM_* survives, a row or not (wire overrides aside)`,
    Object.keys(out).filter((name) => isPrefixedName(name) && !(name in WIRE)).length === 0,
    Object.keys(out).filter(isPrefixedName).join(","));
  check(`${purpose}: an unprefixed app knob from the launch env is dropped (PORT, REPORTS_DIR)`,
    !("PORT" in out) && !("REPORTS_DIR" in out));
  check(`${purpose}: the wire overrides are present and win (PATH as given)`,
    Object.entries(WIRE).every(([name, value]) => out[name] === value));
  check(`${purpose}: HOME SHELL USER LOGNAME TMPDIR CODEX_HOME CLAUDE_CONFIG_DIR pass`,
    ALWAYS_PASS.filter((name) => name !== "PATH").every((name) => out[name] === env[name]));
  check(`${purpose}: an external row (LANG, XDG_STATE_HOME) and an unclaimed name pass`,
    out.LANG === env.LANG && out.XDG_STATE_HOME === env.XDG_STATE_HOME && out.FIXTURE_UNCLAIMED === "kept");
  check(`${purpose}: the input env is never mutated`, same(Object.keys(env), Object.keys(launchEnv())));
}

// --- 2. terminal.passEnv: base, then the env file, then settings ---------------
{
  const env = { ...launchEnv(), FROM_BASE: "base", REPORT_VIEWER_TASKS: "1" };
  const fileEnv = { FROM_FILE: "file", FROM_BASE: "file-loses", ONLY_IN_FILE_UNLISTED: "z", SLACK_APP_TOKEN: "xapp-fixture" };
  const settingsEnv = { FROM_SETTINGS: "settings", FROM_FILE: "settings-loses" };
  const passEnv = ["FROM_BASE", "FROM_FILE", "FROM_SETTINGS", "SCRIPTORIUM_TASKS", "SLACK_APP_TOKEN", "NOT_SET_ANYWHERE"];
  for (const purpose of SPAWNING) {
    const out = childEnv({}, { purpose, env, fileEnv, settingsEnv, passEnv });
    check(`${purpose}: passEnv takes the launch env first, then the env file, then settings`,
      out.FROM_BASE === "base" && out.FROM_FILE === "file" && out.FROM_SETTINGS === "settings");
    check(`${purpose}: an env-file-only name passes only when passEnv lists it`, !("ONLY_IN_FILE_UNLISTED" in out));
    check(`${purpose}: passEnv keeps an app knob by either spelling (SCRIPTORIUM_TASKS finds REPORT_VIEWER_TASKS)`,
      out.SCRIPTORIUM_TASKS === "1");
    check(`${purpose}: a credential listed in passEnv is still skipped`, !("SLACK_APP_TOKEN" in out));
    check(`${purpose}: a listed name set nowhere stays unset`, !("NOT_SET_ANYWHERE" in out));
  }
  const diagnostics = passEnvDiagnostics(passEnv, { env: "SCRIPTORIUM_TERMINAL_PASS_ENV", source: "process" });
  check("passEnvDiagnostics: one `invalid` warning naming the credential, never its value",
    diagnostics.length === 1 && diagnostics[0].level === "warn" && diagnostics[0].code === "invalid" &&
      diagnostics[0].key === "terminal.passEnv" && diagnostics[0].source === "process" &&
      diagnostics[0].reason.includes("SLACK_APP_TOKEN") && !JSON.stringify(diagnostics).includes("xapp-fixture"),
    JSON.stringify(diagnostics));
  check("passEnvDiagnostics: none for a list with no credential", passEnvDiagnostics(["FOO", "BAR"]).length === 0);

  // A name that says which instance this is never reaches a child, even listed:
  // a server started from a shell would claim this one's state dir, port or
  // label, or run bypass-mode agents.
  const identity = ["SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_STATE_DIR", "PORT", "SCRIPTORIUM_MODE",
    "SCRIPTORIUM_SERVICE_LABEL", "REPORT_VIEWER_REQUESTS", "SCRIPTORIUM_LEAK_SWEEP", "SCRIPTORIUM_WORKTREES_ROOT",
    "SCRIPTORIUM_REVIEWS_CODEX_BYPASS"];
  const idEnv = Object.fromEntries(identity.map((name) => [name, "/fixture/live"]));
  for (const purpose of SPAWNING) {
    const out = childEnv({}, { purpose, env: { HOME: "/h", ...idEnv }, fileEnv: idEnv, passEnv: identity });
    check(`${purpose}: passEnv never keeps an isolation, shell-env-only or instance name`,
      identity.every((name) => !(name in out)), identity.filter((name) => name in out).join(","));
  }
  const idDiagnostics = passEnvDiagnostics(identity);
  check("passEnvDiagnostics: one warning per instance name, saying why",
    idDiagnostics.length === identity.length && idDiagnostics.every((d) => d.code === "invalid" && /says which instance this is/.test(d.reason)),
    JSON.stringify(idDiagnostics.map((d) => d.reason)));
  // The wire secrets (per-command tokens the server mints) are credentials too,
  // by either prefix: passEnv looks a name up by both.
  const wireSecrets = SCHEMA.filter((row) => row.wire && row.secret).map((row) => row.env);
  const twinListed = wireSecrets.map((name) => name.replace(/^REPORT_VIEWER_/, "SCRIPTORIUM_"));
  const wsEnv = Object.fromEntries(wireSecrets.map((name) => [name, "fixture-wire-secret"]));
  for (const purpose of SPAWNING) {
    const out = childEnv({}, { purpose, env: { HOME: "/h", ...wsEnv }, fileEnv: wsEnv, passEnv: [...wireSecrets, ...twinListed] });
    check(`${purpose}: passEnv never keeps a wire secret, by either prefix`,
      wireSecrets.length === 2 && [...wireSecrets, ...twinListed].every((name) => !(name in out)),
      Object.keys(out).join(","));
  }
  const wsDiagnostics = passEnvDiagnostics([...wireSecrets, ...twinListed]);
  check("passEnvDiagnostics: a wire secret by either prefix is a credential warning",
    wsDiagnostics.length === 4 && wsDiagnostics.every((d) => /is a credential/.test(d.reason)), JSON.stringify(wsDiagnostics));
  const { refused } = childEnvNames(SCHEMA);
  const isolationNames = SCHEMA.filter((row) => row.isolation).flatMap(rowSpellings);
  check("every isolation row's spelling is refused by passEnv", isolationNames.every((name) => refused.has(name)),
    isolationNames.filter((name) => !refused.has(name)).join(","));
  // A primary-only row (2.11: its env-file line reaches the primary only) is
  // refused too: a child dev server would read it from its launch env.
  const primaryOnlyNames = SCHEMA.filter((row) => !row.secret && Array.isArray(row.fileModes) && !row.fileModes.includes("dev")).flatMap(rowSpellings);
  check("every primary-only row's spelling is refused by passEnv (SCRIPTORIUM_REQUESTS, SCRIPTORIUM_LINEAR, ...); SCRIPTORIUM_API_AUTH (primary and dev) is not",
    primaryOnlyNames.length >= 20 && primaryOnlyNames.includes("SCRIPTORIUM_REQUESTS") && primaryOnlyNames.every((name) => refused.has(name)) &&
      !refused.has("SCRIPTORIUM_API_AUTH"),
    primaryOnlyNames.filter((name) => !refused.has(name)).join(","));
  check("an ordinary app knob may be kept (REPORT_VIEWER_TASKS, SCRIPTORIUM_CODEX_MODEL)",
    !refused.has("REPORT_VIEWER_TASKS") && !refused.has("SCRIPTORIUM_CODEX_MODEL"));
}

// --- 3. passTo: a tool dir an env file set reaches `tool` children only ------
{
  const env = { HOME: "/Users/fixture", PATH: "/usr/bin" };
  const fileEnv = { CODEX_HOME: "/Users/fixture/.codex-file", CODEX_SQLITE_HOME: "/Users/fixture/.codex-db" };
  const tool = childEnv({}, { purpose: "tool", env, fileEnv, passEnv: [] });
  check("passTo: tool gets CODEX_HOME/CODEX_SQLITE_HOME from the env file (the server reads the same dir)",
    tool.CODEX_HOME === fileEnv.CODEX_HOME && tool.CODEX_SQLITE_HOME === fileEnv.CODEX_SQLITE_HOME);
  for (const purpose of SPAWNING.filter((p) => p !== "tool")) {
    const out = childEnv({}, { purpose, env, fileEnv, passEnv: [] });
    check(`passTo: ${purpose} does not get an env-file CODEX_HOME`, !("CODEX_HOME" in out));
  }
  const launched = childEnv({}, { purpose: "tool", env: { ...env, CODEX_HOME: "/launch" }, fileEnv, passEnv: [] });
  check("passTo: the launch env's value beats the env file's", launched.CODEX_HOME === "/launch");
  // A coverage run (5.6): shells, agents and tools never write coverage; a
  // server this one boots still does. Node copies NODE_V8_COVERAGE from
  // process.env into a spawn's env that has no own key for it, so a stripped
  // one stays an own undefined key; a real spawn proves the child sees none.
  const coverage = { ...env, NODE_V8_COVERAGE: "/tmp/fixture/raw" };
  const outs = Object.fromEntries(SPAWNING.map((purpose) => [purpose, childEnv({}, { purpose, env: coverage, fileEnv: {}, passEnv: [] })]));
  const kept = SPAWNING.filter((purpose) => outs[purpose].NODE_V8_COVERAGE !== undefined);
  check("NODE_V8_COVERAGE: stripped from terminal, agent-run, tool and git; kept for server-boot", same(kept, ["server-boot"]), kept.join(","));
  check("NODE_V8_COVERAGE: a stripping purpose leaves it an own undefined key (so Node does not copy it back)",
    SPAWNING.filter((purpose) => purpose !== "server-boot").every((purpose) => Object.hasOwn(outs[purpose], "NODE_V8_COVERAGE")));
  check("NODE_V8_COVERAGE: terminal.passEnv cannot keep it (a shell-env-only row)",
    childEnv({}, { purpose: "terminal", env: coverage, fileEnv: {}, passEnv: ["NODE_V8_COVERAGE"] }).NODE_V8_COVERAGE === undefined);
  if (!process.env.NODE_V8_COVERAGE) {
    check("NODE_V8_COVERAGE: no own key when neither the env nor process.env has it (outside a coverage run nothing changes)",
      SPAWNING.every((purpose) => !Object.hasOwn(childEnv({}, { purpose, env, fileEnv: {}, passEnv: [] }), "NODE_V8_COVERAGE")));
  }
  const raw = tmpDir("child-env-coverage", { reap: true });
  const prior = process.env.NODE_V8_COVERAGE;
  const seen = {};
  process.env.NODE_V8_COVERAGE = raw;
  try {
    for (const purpose of ["tool", "server-boot"]) {
      const spawnEnv = childEnv({}, { purpose, env: { PATH: process.env.PATH, NODE_V8_COVERAGE: raw }, fileEnv: {}, passEnv: [] });
      seen[purpose] = spawnSync(process.execPath, ["-e", "process.stdout.write(process.env.NODE_V8_COVERAGE ?? '(none)')"], { env: spawnEnv, encoding: "utf8" }).stdout;
    }
  } finally {
    if (prior === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = prior;
  }
  check("NODE_V8_COVERAGE: with it in process.env, a real tool child sees none and a server-boot child sees it",
    seen.tool === "(none)" && seen["server-boot"] === raw, JSON.stringify(seen));
}

// --- 4. npm residue: only when npm started the server ---------------------------
{
  const root = "/fixture/checkout";
  const npmPath = [`${root}/node_modules/.bin`, "/fixture/node_modules/.bin",
    "/opt/npm/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin", "/usr/bin", "/bin"].join(path.delimiter);
  const base = { PATH: npmPath, npm_config_prefix: "/opt/npm", INIT_CWD: root, NODE: "/usr/bin/node", COLOR: "1", HOME: "/h" };
  const plain = childEnv({}, { purpose: "terminal", env: base, passEnv: [], rootDir: root });
  check("npm: not started by npm, npm_*, INIT_CWD, NODE, COLOR and PATH pass untouched",
    plain.npm_config_prefix === "/opt/npm" && plain.INIT_CWD === root && plain.NODE && plain.COLOR && plain.PATH === npmPath);
  const npm = childEnv({}, { purpose: "terminal", env: { ...base, npm_lifecycle_event: "start" }, passEnv: [], rootDir: root });
  check("npm: started by npm, npm_* (npm_lifecycle_event too), INIT_CWD, NODE and COLOR are dropped",
    !Object.keys(npm).some((name) => name.startsWith("npm_")) && !("INIT_CWD" in npm) && !("NODE" in npm) && !("COLOR" in npm));
  check("npm: PATH loses npm's prepends and keeps the rest in order", npm.PATH === ["/usr/bin", "/bin"].join(path.delimiter), npm.PATH);
  check("scrubNpmPath: off unless npm started the server", scrubNpmPath(npmPath, { npmLifecycle: false, rootDir: root }) === npmPath);
}

// --- 5. self, purposes, undefined values -------------------------------------
{
  check("self: equals rawEnv() (the env as launched; config resolves as the server's would)",
    JSON.stringify(childEnv({}, { purpose: "self" })) === JSON.stringify({ ...rawEnv() }));
  const selfEnv = launchEnv();
  check("self: nothing stripped, overrides on top",
    JSON.stringify(childEnv({ EXTRA: "1" }, { purpose: "self", env: selfEnv })) === JSON.stringify({ ...selfEnv, EXTRA: "1" }));
  let threw = null;
  try {
    childEnv({}, { purpose: "everything" });
  } catch (error) {
    threw = error;
  }
  check("an unknown purpose throws", threw instanceof TypeError);
  let missing = null;
  try {
    childEnv({});
  } catch (error) {
    missing = error;
  }
  check("a missing purpose throws (every site names one)", missing instanceof TypeError);
  check("purposes are the schema's passTo purposes",
    same(CHILD_ENV_PURPOSES, ["terminal", "agent-run", "git", "tool", "server-boot", "self"]));
  check("an undefined value is dropped", !("GONE" in childEnv({}, { purpose: "tool", env: { GONE: undefined }, passEnv: [] })));
}

// --- 6. the rule per schema row (config-gen --child-env-diff states it) ------
{
  const { stripped, secret } = childEnvNames(SCHEMA);
  const wrong = [];
  for (const row of SCHEMA) {
    for (const name of [...rowSpellings(row), ...(row.exportAs ? [row.exportAs] : [])]) {
      const out = childEnv({}, { purpose: "terminal", env: { [name]: "v" }, passEnv: [] });
      const want = !row.secret && (ALWAYS_PASS.includes(name) || (row.external === true && !isPrefixedName(name)));
      if ((out[name] !== undefined) !== want) wrong.push(`${row.key}:${name}`);
    }
  }
  check("every schema spelling: passed iff an external, non-credential row (or always-passed)", wrong.length === 0, wrong.join(","));
  check("no credential row is external (an external credential would contradict the rule)",
    SCHEMA.filter((row) => row.secret && row.external).length === 0);
  check("the secret set is every credential spelling", CREDENTIALS.every((name) => secret.has(name) && stripped.has(name)));
}

// --- 7. static: each spawn site's purpose, the terminal hosts, no env literals --
{
  const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  // Each `childEnv(` up to its `{ purpose: "x" }`, never across the next call.
  const purposes = (file) =>
    [...read(file).matchAll(/childEnv\((?:(?!childEnv\()[\s\S])*?\{\s*purpose:\s*"([a-z-]+)"/g)].map((m) => m[1]);
  const SITES = {
    "terminal-host.js": ["terminal"],
    "plugins/requests/server/requests.js": ["agent-run", "server-boot"],
    // The pr-reviews plugin's modules and its register(ctx) (server.js's until 3.15).
    "plugins/pr-reviews/server/pr-review-checkout.js": ["git"],
    "plugins/pr-reviews/server/index.js": ["tool"],
    // The platform adapter's tools, the build read's git (5.8:
    // src/server/core/build-info.js) and the Restart preflight's self.
    "server.js": ["tool", "git", "self"],
    // The codex app-server usage read (server.js's until 3.9).
    "plugins/usage/server/usage.js": ["tool"],
    "config.js": ["tool"],
    "plugins/slack/server/codex-slack-answer.js": ["tool"],
    "codex-runner.js": ["tool"],
    // The cswap-accounts plugin's (3.18); a tree without it (a published one) skips them.
    "plugins/cswap-accounts/server/claude-accounts.js": ["tool", "tool"],
    "plugins/cswap-accounts/server/claude-account-credentials.js": ["tool"],
    "plugins/cswap-accounts/server/claude-login-profile.js": ["tool"],
    "plugins/pr-reviews/server/pr-review-agent-settings.js": ["tool"],
  };
  for (const [file, want] of Object.entries(SITES)) {
    if (file.startsWith("plugins/cswap-accounts/") && !fs.existsSync(path.join(ROOT, file))) continue;
    const got = purposes(file);
    check(`${file}: childEnv sites use ${want.join(", ")}`, same(got, want), got.join(","));
  }
  // child-env.js's header tells what it replaced.
  const serverFiles = listFiles(SERVER_GLOBS).filter((name) => name !== "config/child-env.js");
  const stale = serverFiles.filter((name) => /\bchildProcessEnv\b|\bAPP_SECRET_ENV_KEYS\b|\bENV_FILE_KEYS\b/.test(read(name)));
  check("no server module still names childProcessEnv, APP_SECRET_ENV_KEYS or ENV_FILE_KEYS", stale.length === 0, stale.join(","));
  const preflightImports = [...read("restart-preflight.js").matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]);
  check("restart-preflight.js stays a node-built-ins-only leaf (its CLI runs against a target tree; the route's caller passes the self env)",
    preflightImports.length > 0 && preflightImports.every((name) => name.startsWith("node:")), preflightImports.join(","));
  const host = read("terminal-host.js");
  check("the ptyhost daemon spawns with terminalEnv",
    (host.match(/\benv: terminalEnv\(/g) || []).length === 1);
  check("terminalEnv is childEnv's terminal purpose", /function terminalEnv\([^)]*\)\s*\{\s*const env = childEnv\(overrides, \{ purpose: "terminal" \}\);/.test(host));
}

// --- 8. static: the daemon's import graph never reaches config.js ------------
function importGraph(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    const specifiers = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s+["'](\.{1,2}\/[^"']+)["']|import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
    for (const m of text.matchAll(specifiers)) {
      visit(path.resolve(path.dirname(file), m[1] || m[2] || m[3]));
    }
  };
  visit(path.join(ROOT, entry));
  return [...seen].map((file) => path.relative(ROOT, file));
}
{
  const graph = importGraph("ptyhost.js");
  check("ptyhost.js's import graph has no config.js (it would load .env.local into every shell)",
    !graph.includes("config.js"), graph.join(","));
  check("ptyhost.js reads its env through config/env.js", graph.includes(path.join("config", "env.js")));
  const readers = graph.filter((file) => file !== path.join("config", "env.js") &&
    /process\.env\b/.test(fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\/\/[^\n]*/g, "")));
  check("no module in the daemon's graph reads process.env but config/env.js (transcript-lib included)",
    readers.length === 0, readers.join(","));
  const own = importGraph(path.join("config", "child-env.js"));
  check("config/child-env.js's import graph has no config.js (a leaf module can import it alone)",
    !own.includes("config.js"), own.join(","));
}

// --- 9. a real config.js import: the passEnv credential diagnostic --------------
{
  const dir = tmpDir("child-env", { reap: true });
  const envFile = path.join(dir, "fixture.env");
  fs.writeFileSync(envFile, "FIXTURE_FILE_ONLY=from-file\nFIXTURE_FILE_UNLISTED=from-file\nREPORT_VIEWER_TASKS=1\n");
  const script = [
    `const c = await import(${JSON.stringify(path.join(ROOT, "config.js"))});`,
    `const { childEnv } = await import(${JSON.stringify(path.join(ROOT, "config", "child-env.js"))});`,
    `const { rawEnv } = await import(${JSON.stringify(path.join(ROOT, "config", "env.js"))});`,
    "const out = childEnv({}, { purpose: 'terminal' });",
    "const self = childEnv({}, { purpose: 'self' });",
    "process.stdout.write(JSON.stringify({",
    "  diagnostics: c.CONFIG_DIAGNOSTICS.filter((d) => d.key === 'terminal.passEnv'),",
    "  fileOnly: out.FIXTURE_FILE_ONLY ?? null, tasks: out.REPORT_VIEWER_TASKS ?? null,",
    "  credential: 'LINEAR_API_KEY' in out, filledIntoProcess: process.env.FIXTURE_FILE_ONLY ?? null,",
    "  exports: ['childProcessEnv', 'APP_SECRET_ENV_KEYS', 'ENV_FILE_KEYS'].filter((name) => name in c),",
    // The base is the env as launched: no env-file value enters process.env
    // (2.12), and neither `self` nor a shell may carry an unlisted file name.
    "  selfIsRaw: JSON.stringify(self) === JSON.stringify({ ...rawEnv() }),",
    "  unlisted: { process: process.env.FIXTURE_FILE_UNLISTED ?? null, self: self.FIXTURE_FILE_UNLISTED ?? null,",
    "    terminal: out.FIXTURE_FILE_UNLISTED ?? null },",
    "}));",
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module"], {
    input: script,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      HOME: os.homedir(), PATH: process.env.PATH || "/usr/bin:/bin",
      SCRIPTORIUM_STATE_DIR: path.join(dir, "state"), SCRIPTORIUM_MODE: "probe", SCRIPTORIUM_ENV_FILES: envFile,
      SCRIPTORIUM_TERMINAL_PASS_ENV: "FIXTURE_FILE_ONLY,LINEAR_API_KEY",
      LINEAR_API_KEY: "lin_api_fixture_child_env",
    },
  });
  let got = null;
  try {
    got = JSON.parse(run.stdout);
  } catch {
    got = null;
  }
  check("config.js import: ran", got !== null, `${run.status} ${String(run.stderr).slice(0, 400)}`);
  if (got) {
    check("config.js import: a credential in SCRIPTORIUM_TERMINAL_PASS_ENV is one `invalid` diagnostic (process layer)",
      got.diagnostics.length === 1 && got.diagnostics[0].code === "invalid" && got.diagnostics[0].source === "process" &&
        got.diagnostics[0].env === "SCRIPTORIUM_TERMINAL_PASS_ENV" && !JSON.stringify(got.diagnostics).includes("lin_api_fixture"),
      JSON.stringify(got.diagnostics));
    check("config.js import: an env-file-only name listed in passEnv reaches a shell", got.fileOnly === "from-file");
    check("config.js import: no env-file value enters process.env (2.12), and an unlisted app knob never reaches a shell",
      got.filledIntoProcess === null && got.tasks === null);
    check("config.js import: the listed credential never reaches a shell", got.credential === false);
    check("config.js import: childProcessEnv, APP_SECRET_ENV_KEYS and ENV_FILE_KEYS are gone", got.exports.length === 0,
      got.exports.join(","));
    check("config.js import: self is the captured rawEnv() (the env as launched)", got.selfIsRaw === true);
    check("config.js import: an unlisted env-file name reaches neither process.env (2.12), self nor a shell",
      got.unlisted.process === null && got.unlisted.self === null && got.unlisted.terminal === null,
      JSON.stringify(got.unlisted));
  }
}

finish("probe-child-env");
