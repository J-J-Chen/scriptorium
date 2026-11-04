// scripts/probe-config-schema.mjs — pure unit probe for the typed config schema
// (config/schema.js), the loader (config/load.js) and config/env.js (phase 2
// increment 2.3a). No server, no network, no file writes.
// Run: node scripts/probe-config-schema.mjs
//
//   (a) the real schema is well formed, and the validator catches each defect
//   (b) the wire set the schema declares equals the one generated from source
//   (c) precedence: process > file > settings > default, "" on secret and
//       non-secret rows, sources and fileModes; a credential's refused file
//       line (2.6a) is info: one aggregated log line, never the card
//   (d) the boolean grammar
//   (e) numbers: zeroMeans per label, clamping, non-integers
//   (f) mirrorDemandHoldMs's truth rows through its schema row
//   (g) every diagnostic code; an isolation conflict throws; no value leaks
//   (h) aliases: every spelling of every real row resolves it, implied
//       SCRIPTORIUM_ spellings included; a removed key (2.6b's Connect env
//       files too); the REAL_CLAUDE override; the credential rows read their
//       file line on the primary only; the loopback-only Linear seam (2.6b)
//   (i) config/env.js readRow, readRowText and readRowOrigin with and without installResolved
//   (j) drift: names the code reads that no row covers (a failure)
//   (k) 2.3b: every config.js export against its pre-2.3b expression, five arms;
//       2.12: no env-file name lands in process.env (the old fill added the
//       old ENV_FILE_KEYS); 2.6a: a child's import leaves no credential name in
//       its process.env. (k), (l), (o) and (p) evaluate each old expression
//       over the pre-2.12 process.env, rebuilt by scripts/fixtures/legacy-process-env.mjs
//   (l) 2.4b: every module read 2.4b moved to readRow against its pre-2.4b
//       expression, eight arms
//   (o) 2.5a: every server.js read 2.5a moved to readRow against its pre-2.5a
//       expression, the same arms (run right after (l))
//   (p) 2.5b: the same for the Slack area's server.js reads (right after (o))
//   (m) parseEnvText, envView, fileDiagnosticsCard
//   (n) scripts/config-gen.mjs on temp files: its classes, the child-env diff, rename hints
//   (q) 2.12: the eslint no-restricted-syntax ban on process.env, through ESLint's Node API
//   (r) 5.13: legacyDefault and the budget preset: which default a row falls
//       back to under each preset, precedence unchanged, the real budget rows
//   (s) 5.20a: the browser scrollback row's truth table (/api/config terminalScrollback),
//       with 5.20's D16 defaults; 5.20's mirror eviction rows and their seam
//   (t) 2.11: resolveInstanceMode, isLoopbackUrl and upstreamAllowed truth
//       tables (config.js's pure exports, through a child's import)
//   (u) 5.9: the FE auto-reload row (/api/config autoReload: on, off under the
//       legacy preset) and the probe-only asset salt seam (shell env only)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SCHEMA, mirrorDemandHoldMs } from "../config/schema.js";
import {
  BUDGET_PRESETS, coerceValue, diagnosticLines, envView, fileDiagnosticsCard, parseEnvText, presetRow, resolveConfig,
  rowSpellings, schemaProblems, schemaWireNames,
} from "../config/load.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { RUNNER_ONLY_WIRE, generatedWireNames, namesFromSourceText, scannedFiles as envScannedFiles } from "./probe-env-example.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The process.env a config.js import left before 2.12 (the migration sections' oracle).
const LEGACY_ENV_URL = pathToFileURL(path.join(ROOT, "scripts/fixtures/legacy-process-env.mjs")).href;
const PF = ["process", "file"];
const PFS = ["process", "file", "settings"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const codes = (diagnostics) => diagnostics.map((d) => `${d.code}:${d.env ?? d.key}:${d.source}`).sort();
const byEnv = new Map(SCHEMA.map((row) => [row.env, row]));
// The 11 credential env names as a literal (phase 0's list, which config.js
// exported until 2.4a derived every child's env from the schema): the schema's
// secret rows must spell exactly these, and (k) checks none survives config.js.
const CREDENTIAL_NAMES = Object.freeze(["LINEAR_API_KEY", "LINEAR_API_TOKEN", "SLACK_API_TOKEN", "SLACK_API_KEY",
  "SLACK_APP_TOKEN", "SLACK_RELAY_URL", "SLACK_RELAY_TOKEN", "GMAIL_OAUTH_CLIENT_ID", "GMAIL_OAUTH_CLIENT_SECRET",
  "ANTHROPIC_ADMIN_KEY", "ANTHROPIC_COST_WORKSPACE_ID"]);

// --- (a) well-formedness -------------------------------------------------------
{
  const problems = schemaProblems(SCHEMA);
  check(`the real schema (${SCHEMA.length} rows) is well formed`, problems.length === 0, problems.slice(0, 12).join("; "));
  check("every row and its arrays are frozen", Object.isFrozen(SCHEMA) &&
    SCHEMA.every((row) => Object.isFrozen(row) && (!row.aliases || Object.isFrozen(row.aliases))));

  const base = { key: "fixture.knob", env: "SCRIPTORIUM_FIXTURE_KNOB", aliases: ["REPORT_VIEWER_FIXTURE_KNOB"], type: "string",
    scope: "test", sources: PF, doc: "a fixture" };
  const flags = (rows, pattern) => schemaProblems(rows).some((p) => pattern.test(p));
  const defects = [
    ["an unknown field (a typo)", [{ ...base, defualt: "x" }], /unknown field defualt/],
    ["a numeric row with no zeroMeans", [{ ...base, type: "int", default: 1 }], /zeroMeans/],
    ["a default outside min..max", [{ ...base, type: "int", default: 9, max: 5, zeroMeans: "default" }], /outside min\.\.max/],
    ["an enum default not in values", [{ ...base, type: "enum", values: ["a"], default: "b" }], /not one of values/],
    ["a REPORT_VIEWER_ env (the canonical spelling is SCRIPTORIUM_)", [{ ...base, env: "REPORT_VIEWER_FIXTURE_KNOB", aliases: [] }], /canonical/],
    ["a SCRIPTORIUM_ env without its legacy alias", [{ ...base, aliases: [] }], /must list REPORT_VIEWER_FIXTURE_KNOB/],
    ["a duplicate key", [base, { ...base, env: "SCRIPTORIUM_OTHER", aliases: ["REPORT_VIEWER_OTHER"] }], /duplicate key/],
    ["a shared spelling", [base, { ...base, key: "fixture.other" }], /already belongs to fixture\.knob/],
    ["an alias's implied SCRIPTORIUM_ spelling shared with another row's alias",
      [{ ...base, env: "SCRIPTORIUM_FX_Z", aliases: ["REPORT_VIEWER_FX_Z", "REPORT_VIEWER_FX_Y"] },
        { ...base, key: "fixture.other", env: "FX_UNPREFIXED", aliases: ["SCRIPTORIUM_FX_Y"] }],
      /spelling SCRIPTORIUM_FX_Y already belongs/],
    ["a wire row with an alias", [{ key: "wire.x", env: "REPORT_VIEWER_X", aliases: ["REPORT_VIEWER_Y"], type: "string",
      scope: "internal", wire: true, doc: "w" }], /exactly one spelling/],
    ["a wire row that collides with an input alias", [base, { key: "wire.x", env: "REPORT_VIEWER_FIXTURE_KNOB", aliases: [],
      type: "string", scope: "internal", wire: true, doc: "w" }], /also an input spelling/],
    ["an external row with a prefixed name", [{ ...base, external: true }], /external name is never/],
    ["sources without process", [{ ...base, sources: ["file"] }], /includes process/],
    ["a bad fileModes", [{ ...base, fileModes: ["live"] }], /fileModes/],
    ["emptyMeans \"value\" on a bool row", [{ ...base, type: "bool", emptyMeans: "value" }], /emptyMeans "value" is for/],
    ["emptyMeans on a secret row", [{ ...base, type: "secret", secret: true, emptyMeans: "unset" }], /secret row's empty value/],
    ["min/max on a parse row (it owns its range)", [{ ...base, type: "ms", zeroMeans: "value", min: 1, parse: Number }], /owns its range/],
    ["an unknown emptyMeans", [{ ...base, emptyMeans: "none" }], /emptyMeans must be one of/],
    ["a passTo naming no child purpose (2.4a)", [{ ...base, passTo: ["shell"] }], /passTo must be a subset/],
    ["a passTo that is not a list", [{ ...base, passTo: "tool" }], /passTo must be a subset/],
    ["settingsCreate true (only false is meaningful)", [{ ...base, sources: PFS, settingsCreate: true }], /settingsCreate is false or absent/],
    ["settingsCreate on a row with no settings source", [{ ...base, settingsCreate: false }], /settingsCreate is for a settings row/],
    ["a legacyDefault outside min..max (5.13)",
      [{ ...base, type: "bytes", default: 4, min: 2, zeroMeans: "default", legacyDefault: 1 }], /legacyDefault is outside min\.\.max/],
    ["a legacyDefault of the wrong type", [{ ...base, type: "bool", legacyDefault: "on" }], /a bool legacyDefault is true, false or absent/],
    ["a legacyDefault not in an enum's values", [{ ...base, type: "enum", values: ["a", "b"], default: "a", legacyDefault: "c" }],
      /legacyDefault is not one of values/],
    ["a legacyDefault on a credential row", [{ ...base, type: "secret", secret: true, legacyDefault: "x" }], /legacyDefault is for an input row/],
    ["a legacyDefault on a removed row", [{ key: "removed.x", env: "SCRIPTORIUM_RX", aliases: ["REPORT_VIEWER_RX"], removed: "gone",
      legacyDefault: 1 }], /a removed row has no legacyDefault/],
  ];
  for (const [label, rows, pattern] of defects) check(`validator: ${label} is a problem`, flags(rows, pattern), schemaProblems(rows).join("; "));
  let crash = null;
  let named = [];
  try {
    named = schemaProblems([{ ...base, env: undefined }, { ...base, key: "fixture.alias", aliases: [5] },
      { key: "removed.x", removed: "gone" }, { key: "wire.x", aliases: [], type: "string", scope: "internal", wire: true, doc: "w" }]);
  } catch (err) {
    crash = err;
  }
  check("validator: a row with no env or a non-string alias is named, never a crash",
    !crash && named.some((p) => p.startsWith("fixture.knob: env")) && named.some((p) => p.startsWith("fixture.alias: aliases")) &&
    named.some((p) => p.startsWith("removed.x: env")) && named.some((p) => p.startsWith("wire.x: env")), crash?.message || named.join("; "));
  check("validator: an exportAs equal to the row's own alias is allowed (the binary-override pattern)",
    schemaProblems([{ ...base, exportAs: "REPORT_VIEWER_FIXTURE_KNOB" }]).length === 0,
    schemaProblems([{ ...base, exportAs: "REPORT_VIEWER_FIXTURE_KNOB" }]).join("; "));
  check("validator: two rows exporting one wire name is a problem",
    flags([{ ...base, exportAs: "REPORT_VIEWER_W" }, { key: "wire.w", env: "REPORT_VIEWER_W", aliases: [], type: "string",
      scope: "internal", wire: true, doc: "w" }], /also exported/));
}

// --- (b) the wire set ----------------------------------------------------------
// Generated from source by probe-env-example's generatedWireNames (the spawn
// envs and the shims; RUNNER_ONLY_WIRE when the runner is absent).
{
  const generated = generatedWireNames(ROOT);
  const declared = schemaWireNames(SCHEMA);
  const hasRunner = fs.existsSync(path.join(ROOT, "claude-session-runner.js"));
  const missing = [...generated].filter((n) => !declared.has(n)).sort();
  const extra = [...declared].filter((n) => !generated.has(n) && (hasRunner || !RUNNER_ONLY_WIRE.includes(n))).sort();
  if (hasRunner) {
    // Only the runner exports them: a published tree's wire set is the rest.
    const withoutRunner = generatedWireNames(ROOT, { runner: false });
    const runnerOnly = [...generated].filter((n) => !withoutRunner.has(n)).sort();
    check("RUNNER_ONLY_WIRE is exactly the wire names only claude-session-runner.js exports",
      JSON.stringify(runnerOnly) === JSON.stringify([...RUNNER_ONLY_WIRE].sort()), runnerOnly.join(", "));
  }
  check(`the schema's wire set equals the ${generated.size} names generated from the spawn envs and the shims`,
    missing.length === 0 && extra.length === 0,
    `${missing.length ? `no row: ${missing.join(", ")}` : ""}${extra.length ? ` not exported: ${extra.join(", ")}` : ""}`);
  check("REPORT_VIEWER_CURSOR_PLUGIN stays wire-only (exported, never an input spelling)",
    byEnv.get("REPORT_VIEWER_CURSOR_PLUGIN")?.wire === true &&
    !SCHEMA.some((row) => !row.wire && rowSpellings(row).includes("REPORT_VIEWER_CURSOR_PLUGIN")));
  const wireRead = resolveConfig({ processEnv: { REPORT_VIEWER_SIGNAL_URL: "http://127.0.0.1:1/x" }, schema: SCHEMA });
  check("an inherited wire name is never read and raises no diagnostic",
    !Object.values(wireRead.values).includes("http://127.0.0.1:1/x") &&
    !wireRead.diagnostics.some((d) => d.env === "REPORT_VIEWER_SIGNAL_URL"));
}

// --- (c) precedence ------------------------------------------------------------
const S = { key: "fx.str", env: "SCRIPTORIUM_FX_STR", aliases: ["REPORT_VIEWER_FX_STR"], type: "string", default: "dflt",
  scope: "user", sources: PFS, doc: "x" };
const SECRET = { key: "fx.secret", env: "FX_SECRET", aliases: [], type: "secret", secret: true, scope: "integration",
  sources: PF, doc: "x" };
// A credential row as 2.6a writes them: only the primary reads its file line.
const SECRET_PRIMARY = { key: "fx.secretPrimary", env: "FX_SECRET_PF", aliases: [], type: "secret", secret: true,
  scope: "integration", sources: PF, fileModes: ["primary"], doc: "x" };
const PRIMARY_FILE = { key: "fx.primaryFile", env: "SCRIPTORIUM_FX_PF", aliases: ["REPORT_VIEWER_FX_PF"], type: "string",
  default: "dflt", scope: "integration", sources: PFS, fileModes: ["primary"], doc: "x" };
const SHELL_ONLY = { key: "fx.shellOnly", env: "SCRIPTORIUM_FX_SO", aliases: ["REPORT_VIEWER_FX_SO"], type: "string",
  default: "dflt", scope: "internal", sources: ["process"], doc: "x" };
const NO_SETTINGS = { key: "fx.noSettings", env: "SCRIPTORIUM_FX_NS", aliases: ["REPORT_VIEWER_FX_NS"], type: "string",
  default: "dflt", scope: "tuning", sources: PF, doc: "x" };
const EMPTY_STR = { key: "fx.emptyStr", env: "SCRIPTORIUM_FX_ES", aliases: ["REPORT_VIEWER_FX_ES"], type: "string",
  default: "dflt", emptyMeans: "value", scope: "user", sources: PFS, doc: "x" };
const EMPTY_LIST = { key: "fx.emptyList", env: "SCRIPTORIUM_FX_EL", aliases: ["REPORT_VIEWER_FX_EL"], type: "list",
  emptyMeans: "value", scope: "test", sources: PF, doc: "x" };
const EMPTY_UNSET = { key: "fx.emptyUnset", env: "SCRIPTORIUM_FX_EU", aliases: ["REPORT_VIEWER_FX_EU_A", "REPORT_VIEWER_FX_EU_B", "REPORT_VIEWER_FX_EU"],
  type: "path", emptyMeans: "unset", scope: "user", sources: PF, doc: "x" };
const EMPTY_NUM = { key: "fx.emptyNum", env: "SCRIPTORIUM_FX_EN", aliases: ["REPORT_VIEWER_FX_EN"], type: "ms", default: 500,
  zeroMeans: "value", emptyMeans: "value", scope: "tuning", sources: PF, doc: "x" };
const FX = [S, SECRET, SECRET_PRIMARY, PRIMARY_FILE, SHELL_ONLY, NO_SETTINGS, EMPTY_STR, EMPTY_LIST, EMPTY_UNSET, EMPTY_NUM];
{
  check("fixture rows are well formed", schemaProblems(FX).length === 0, schemaProblems(FX).join("; "));
  const r = (processEnv, fileEnv, settings, mode = "primary") => resolveConfig({ processEnv, fileEnv, settings, schema: FX, mode });
  const settings = { fx: { str: "set", primaryFile: "set", shellOnly: "set", noSettings: "set" } };
  const table = [
    ["process beats file and settings", r({ SCRIPTORIUM_FX_STR: "p" }, { SCRIPTORIUM_FX_STR: "f" }, settings), "fx.str", "p", "process"],
    ["a legacy process spelling beats a canonical file one", r({ REPORT_VIEWER_FX_STR: "p" }, { SCRIPTORIUM_FX_STR: "f" }, settings), "fx.str", "p", "process"],
    ["file beats settings", r({}, { REPORT_VIEWER_FX_STR: "f" }, settings), "fx.str", "f", "file"],
    ["settings beats the default", r({}, {}, settings), "fx.str", "set", "settings"],
    ["the default when nothing is set", r({}, {}, {}), "fx.str", "dflt", "default"],
    ["values are trimmed", r({ SCRIPTORIUM_FX_STR: "  p  " }, {}, {}), "fx.str", "p", "process"],
    ["\"\" in process: the default, source process, file and settings blocked",
      r({ SCRIPTORIUM_FX_STR: "" }, { SCRIPTORIUM_FX_STR: "f" }, settings), "fx.str", "dflt", "process"],
    ["\"  \" counts as \"\"", r({ SCRIPTORIUM_FX_STR: "  " }, { SCRIPTORIUM_FX_STR: "f" }, settings), "fx.str", "dflt", "process"],
    ["\"\" in a file: the default, source file, settings blocked", r({}, { SCRIPTORIUM_FX_STR: "" }, settings), "fx.str", "dflt", "file"],
    ["a secret from process", r({ FX_SECRET: "s1" }, { FX_SECRET: "s2" }, {}), "fx.secret", "s1", "process"],
    ["a secret from a file", r({}, { FX_SECRET: "s2" }, {}), "fx.secret", "s2", "file"],
    ["\"\" on a secret row is suppressed: undefined, source none, the file blocked",
      r({ FX_SECRET: "" }, { FX_SECRET: "s2" }, {}), "fx.secret", undefined, "none"],
    ["\"\" in a file on a secret row is suppressed too", r({}, { FX_SECRET: "" }, {}), "fx.secret", undefined, "none"],
    ["an unset secret is undefined from the default", r({}, {}, {}), "fx.secret", undefined, "default"],
    ["fileModes primary: a primary instance reads the file", r({}, { SCRIPTORIUM_FX_PF: "f" }, settings, "primary"), "fx.primaryFile", "f", "file"],
    ["fileModes primary: a dev instance skips the file, settings next", r({}, { SCRIPTORIUM_FX_PF: "f" }, settings, "dev"), "fx.primaryFile", "set", "settings"],
    ["fileModes primary: a probe still reads process", r({ SCRIPTORIUM_FX_PF: "p" }, {}, {}, "probe"), "fx.primaryFile", "p", "process"],
    ["a primary-only secret: the primary reads the file", r({}, { FX_SECRET_PF: "s2" }, {}, "primary"), "fx.secretPrimary", "s2", "file"],
    ["a primary-only secret: a dev instance skips the file (undefined from the default)",
      r({}, { FX_SECRET_PF: "s2" }, {}, "dev"), "fx.secretPrimary", undefined, "default"],
    ["a primary-only secret: a probe still reads process", r({ FX_SECRET_PF: "s1" }, { FX_SECRET_PF: "s2" }, {}, "probe"),
      "fx.secretPrimary", "s1", "process"],
    ["a shell-env-only row ignores a file value", r({}, { REPORT_VIEWER_FX_SO: "f" }, settings), "fx.shellOnly", "dflt", "default"],
    ["a row without the settings source ignores settings", r({}, {}, settings), "fx.noSettings", "dflt", "default"],
    ["emptyMeans value: \"\" is the empty string, source process", r({ SCRIPTORIUM_FX_ES: "" }, { SCRIPTORIUM_FX_ES: "f" }, {}),
      "fx.emptyStr", "", "process"],
    ["emptyMeans value: unset is still the default", r({}, {}, {}), "fx.emptyStr", "dflt", "default"],
    ["emptyMeans value: an empty settings value is skipped", r({}, {}, { fx: { emptyStr: "" } }), "fx.emptyStr", "dflt", "default"],
    ["emptyMeans value on a number: \"\" is 0 (zeroMeans applies)", r({ SCRIPTORIUM_FX_EN: "" }, {}, {}), "fx.emptyNum", 0, "process"],
    ["emptyMeans unset: an empty earlier alias yields to a set later one",
      r({ REPORT_VIEWER_FX_EU_A: "", REPORT_VIEWER_FX_EU_B: "/b" }, {}, {}), "fx.emptyUnset", "/b", "process"],
    ["emptyMeans unset: an all-empty process layer falls through to the file",
      r({ SCRIPTORIUM_FX_EU: "", REPORT_VIEWER_FX_EU_A: "" }, { REPORT_VIEWER_FX_EU_B: "/f" }, {}), "fx.emptyUnset", "/f", "file"],
    ["emptyMeans unset: all empty is unset", r({ SCRIPTORIUM_FX_EU: "" }, {}, {}), "fx.emptyUnset", undefined, "default"],
    ["emptyMeans unset: a spelling the process env set to \"\" shadows its own file line (the load never fills over it)",
      r({ REPORT_VIEWER_FX_EU_B: "" }, { REPORT_VIEWER_FX_EU_B: "/f" }, {}), "fx.emptyUnset", undefined, "default"],
    ["emptyMeans unset: ... and its prefix twin's file line",
      r({ SCRIPTORIUM_FX_EU: "" }, { REPORT_VIEWER_FX_EU: "/f" }, {}), "fx.emptyUnset", undefined, "default"],
  ];
  for (const [label, out, key, value, source] of table) {
    check(`precedence: ${label}`, out.values[key] === value && out.sources[key] === source,
      `got ${JSON.stringify(out.values[key])} from ${out.sources[key]}`);
  }
  const dev = r({}, { SCRIPTORIUM_FX_PF: "f", REPORT_VIEWER_FX_SO: "f" }, {}, "dev");
  check("a refused file value is a file-forbidden diagnostic (fileModes and sources alike)",
    same(codes(dev.diagnostics).filter((c) => c.startsWith("file-forbidden")),
      ["file-forbidden:REPORT_VIEWER_FX_SO:file", "file-forbidden:SCRIPTORIUM_FX_PF:file"]), codes(dev.diagnostics).join(" "));
  // 2.6a: a credential's refused file line is expected (every worktree shares
  // the primary's .env.local), so it is info: one aggregated log line, never
  // the card. A non-secret row's refused line stays a warning with its own line.
  const level = (out, env) => out.diagnostics.find((d) => d.code === "file-forbidden" && d.env === env)?.level;
  const credDev = r({}, { FX_SECRET_PF: "fx-secret-value", SCRIPTORIUM_FX_PF: "f" }, {}, "dev");
  const credProbe = r({}, { FX_SECRET_PF: "fx-secret-value" }, {}, "probe");
  check("a primary-only secret's file line off the primary is an info file-forbidden (dev and probe); a non-secret row's stays warn",
    same(codes(credDev.diagnostics), ["file-forbidden:FX_SECRET_PF:file", "file-forbidden:SCRIPTORIUM_FX_PF:file"]) &&
    level(credDev, "FX_SECRET_PF") === "info" && level(credDev, "SCRIPTORIUM_FX_PF") === "warn" &&
    level(credProbe, "FX_SECRET_PF") === "info", JSON.stringify(credDev.diagnostics));
  check("the primary reads the same credential line with no diagnostic",
    r({}, { FX_SECRET_PF: "fx-secret-value" }, {}, "primary").diagnostics.length === 0);
  const AGGREGATE = (n) => `[config] info file-forbidden ${n} credential lines in the env files are not used: only the primary instance reads them`;
  check("log lines: the credential info is the aggregated line, the non-secret warn keeps its own line",
    same(diagnosticLines(credDev.diagnostics), ["[config] warn file-forbidden fx.primaryFile source=file", AGGREGATE(1)]),
    diagnosticLines(credDev.diagnostics).join(" | "));
  // Three of the real credential rows (fictional values) and a shell-only name.
  const CREDENTIAL_LINES = { SLACK_API_TOKEN: "xoxp-fake-cfg-1", LINEAR_API_TOKEN: "lin_api_fake_cfg_2", GMAIL_OAUTH_CLIENT_ID: "fake-client-cfg-3" };
  const realCreds = resolveConfig({ fileEnv: CREDENTIAL_LINES, schema: SCHEMA, mode: "dev" });
  const realMixed = resolveConfig({ fileEnv: { ...CREDENTIAL_LINES, SCRIPTORIUM_STATE_DIR: "/fx/state" }, schema: SCHEMA, mode: "probe" });
  const mixedLines = diagnosticLines(realMixed.diagnostics);
  check("the real credential rows: N refused lines are N info diagnostics and ONE aggregated line, no per-row line",
    realCreds.diagnostics.length === 3 && realCreds.diagnostics.every((d) => d.code === "file-forbidden" && d.level === "info") &&
    same(diagnosticLines(realCreds.diagnostics), [AGGREGATE(3)]) &&
    same(mixedLines, ["[config] warn file-forbidden instance.stateDir source=file", AGGREGATE(3)]),
    `${codes(realCreds.diagnostics).join(" ")} | ${mixedLines.join(" | ")}`);
  // 2.11: an integration row's refused file line (integrations.*: primary
  // only) is expected too: info, its own aggregated line; the primary reads it.
  const INTEGRATION_AGGREGATE = (n) =>
    `[config] info file-forbidden ${n} integration lines in the env files are not used: only the primary instance reads them`;
  const integrationLines = { SCRIPTORIUM_WHATSAPP: "1", SCRIPTORIUM_REQUESTS: "1", SCRIPTORIUM_LINEAR: "0" };
  const realIntegrations = resolveConfig({ fileEnv: { ...integrationLines, SLACK_API_TOKEN: "xoxp-fake-cfg-1" }, schema: SCHEMA, mode: "dev" });
  check("the real integration rows: a dev instance's refused lines are info, one integration line beside the credential line",
    realIntegrations.diagnostics.length === 4 &&
      realIntegrations.diagnostics.every((d) => d.code === "file-forbidden" && d.level === "info") &&
      same(diagnosticLines(realIntegrations.diagnostics), [AGGREGATE(1), INTEGRATION_AGGREGATE(3)]) &&
      realIntegrations.values["integrations.whatsapp.enabled"] !== true && realIntegrations.values["integrations.requests.enabled"] !== true,
    `${codes(realIntegrations.diagnostics).join(" ")} | ${diagnosticLines(realIntegrations.diagnostics).join(" | ")}`);
  const primaryIntegrations = resolveConfig({ fileEnv: integrationLines, schema: SCHEMA, mode: "primary" });
  check("the real integration rows: the primary reads the same lines (WHATSAPP and REQUESTS file-sourced, 2.11) with no diagnostic",
    primaryIntegrations.diagnostics.length === 0 && primaryIntegrations.values["integrations.whatsapp.enabled"] === true &&
      primaryIntegrations.sources["integrations.requests.enabled"] === "file" && primaryIntegrations.values["integrations.linear.enabled"] === false,
    JSON.stringify(primaryIntegrations.diagnostics));
  check("no credential diagnostic or line carries a value or a credential's name",
    !/fake-cfg|fake_cfg/.test(JSON.stringify(realMixed.diagnostics) + mixedLines.join("\n")) &&
    !mixedLines.some((line) => /SLACK_API_TOKEN|LINEAR_API_TOKEN|GMAIL_OAUTH_CLIENT_ID|slack\.|linear\.|google\./.test(line)));
  const mixedCard = fileDiagnosticsCard(realMixed.diagnostics);
  check("fileDiagnosticsCard: only-info credential diagnostics are no card; mixed, it counts the warning alone",
    fileDiagnosticsCard(realCreds.diagnostics) === null && fileDiagnosticsCard(credProbe.diagnostics) === null &&
    mixedCard?.title === "An env file line is not used as written" && mixedCard.body.startsWith("file-forbidden SCRIPTORIUM_STATE_DIR. ") &&
    !/SLACK_API_TOKEN|LINEAR_API_TOKEN|GMAIL_OAUTH_CLIENT_ID/.test(mixedCard.body), JSON.stringify(mixedCard));
  const shadow = r({ REPORT_VIEWER_FX_EU_A: "", REPORT_VIEWER_FX_EU_B: "/b" }, {}, {});
  check("emptyMeans unset: the skipped empty spelling raises no conflict",
    !shadow.diagnostics.some((d) => d.code === "conflict"), codes(shadow.diagnostics).join(" "));
  const both = r({ REPORT_VIEWER_FX_SO: "p" }, { REPORT_VIEWER_FX_SO: "f", SCRIPTORIUM_FX_PF: "f" }, {}, "dev");
  check("a refused file value is reported even when the process env set the row",
    both.values["fx.shellOnly"] === "p" &&
    same(codes(both.diagnostics).filter((c) => c.startsWith("file-forbidden")),
      ["file-forbidden:REPORT_VIEWER_FX_SO:file", "file-forbidden:SCRIPTORIUM_FX_PF:file"]), codes(both.diagnostics).join(" "));
  const emptyList = r({}, { REPORT_VIEWER_FX_EL: "" }, {});
  check("emptyMeans value: \"\" on a list row is [] from that layer (unset stays undefined)",
    same(emptyList.values["fx.emptyList"], []) && emptyList.sources["fx.emptyList"] === "file" &&
    r({}, {}, {}).values["fx.emptyList"] === undefined);
  const out = r({ SCRIPTORIUM_FX_STR: "p" }, {}, {});
  check("values and sources come back frozen", Object.isFrozen(out.values) && Object.isFrozen(out.sources) && Object.isFrozen(out.diagnostics));
}

// --- (r) the budget preset (5.13) ------------------------------------------------
{
  const row = { key: "fx.budget", env: "SCRIPTORIUM_FX_BUDGET", aliases: ["REPORT_VIEWER_FX_BUDGET"], type: "bytes",
    default: 10, legacyDefault: 30, min: 2, zeroMeans: "default", scope: "tuning", sources: ["process", "file", "settings"], doc: "a budget" };
  const plain = { ...row, key: "fx.plain", env: "SCRIPTORIUM_FX_PLAIN", aliases: ["REPORT_VIEWER_FX_PLAIN"], legacyDefault: undefined };
  delete plain.legacyDefault;
  check("a well-formed legacyDefault row is no problem", schemaProblems([row, plain]).length === 0, schemaProblems([row, plain]).join("; "));
  check("BUDGET_PRESETS is default and legacy", same(BUDGET_PRESETS, ["default", "legacy"]));
  check("presetRow: legacy swaps in the legacyDefault; default, an unknown preset or a row without one is the row itself",
    presetRow(row, "legacy").default === 30 && presetRow(row, "default") === row && presetRow(row, "bogus") === row &&
    presetRow(plain, "legacy") === plain && row.default === 10);
  const r = (preset, processEnv = {}, fileEnv = {}, settings = {}) =>
    resolveConfig({ processEnv, fileEnv, settings, schema: [row, plain], mode: "primary", ...(preset ? { preset } : {}) });
  const table = [
    ["no preset given: the default preset", r(undefined), 10, "default"],
    ["preset default: the default", r("default"), 10, "default"],
    ["preset legacy: the legacyDefault", r("legacy"), 30, "default"],
    ["legacy, the process env set: the process value", r("legacy", { SCRIPTORIUM_FX_BUDGET: "7" }), 7, "process"],
    ["legacy, an env file set: the file value", r("legacy", {}, { REPORT_VIEWER_FX_BUDGET: "8" }), 8, "file"],
    ["legacy, settings.json set: the stored value", r("legacy", {}, {}, { fx: { budget: 9 } }), 9, "settings"],
    ["legacy, zeroMeans default: 0 is the legacyDefault", r("legacy", { SCRIPTORIUM_FX_BUDGET: "0" }), 30, "process"],
    ["legacy, \"\" is the legacyDefault", r("legacy", { SCRIPTORIUM_FX_BUDGET: "" }), 30, "process"],
    ["legacy, an invalid value is the legacyDefault", r("legacy", { SCRIPTORIUM_FX_BUDGET: "lots" }), 30, "process"],
    ["default, an invalid value is the default", r("default", { SCRIPTORIUM_FX_BUDGET: "lots" }), 10, "process"],
    ["legacy, below min clamps to min, not the default", r("legacy", { SCRIPTORIUM_FX_BUDGET: "1" }), 2, "process"],
  ];
  for (const [label, out, value, source] of table) {
    check(`budget preset: ${label}`, out.values["fx.budget"] === value && out.sources["fx.budget"] === source,
      `got ${JSON.stringify(out.values["fx.budget"])} from ${out.sources["fx.budget"]}`);
  }
  check("budget preset: a row without a legacyDefault is the same under both presets",
    r("legacy").values["fx.plain"] === 10 && r("default").values["fx.plain"] === 10);
  const budgetRows = SCHEMA.filter((schemaRow) => schemaRow.legacyDefault !== undefined).map((schemaRow) => schemaRow.key);
  const tail = SCHEMA.find((schemaRow) => schemaRow.key === "terminal.transcriptTailBytes");
  check("the real budget rows: the transcript tail is 10 MiB new, 30 MiB legacy (D16)",
    budgetRows.includes("terminal.transcriptTailBytes") && tail.default === 10 * 1024 * 1024 && tail.legacyDefault === 30 * 1024 * 1024 &&
    resolveConfig({ schema: SCHEMA, mode: "probe" }).values["terminal.transcriptTailBytes"] === 10 * 1024 * 1024 &&
    resolveConfig({ schema: SCHEMA, mode: "probe", preset: "legacy" }).values["terminal.transcriptTailBytes"] === 30 * 1024 * 1024,
    budgetRows.join(", "));
  check("the real budget rows: no settings row carries a legacyDefault yet (a creation would skip it)",
    SCHEMA.filter((schemaRow) => schemaRow.legacyDefault !== undefined && schemaRow.sources?.includes("settings")).length === 0);
}

// --- (d) the boolean grammar ---------------------------------------------------
{
  const B = { key: "fx.flag", env: "SCRIPTORIUM_FX_FLAG", aliases: ["REPORT_VIEWER_FX_FLAG"], type: "bool", default: false,
    scope: "test", sources: PF, doc: "x" };
  const B_ON = { ...B, key: "fx.flagOn", env: "SCRIPTORIUM_FX_ON", aliases: ["REPORT_VIEWER_FX_ON"], default: true };
  const flag = (raw, row = B) => resolveConfig({ processEnv: { [row.env]: raw }, schema: [row] });
  for (const raw of ["1", "true", "on", "yes", "TRUE", "Yes", "On", " 1 "]) {
    check(`bool: ${JSON.stringify(raw)} is true`, flag(raw).values["fx.flag"] === true && !flag(raw).diagnostics.length);
  }
  for (const raw of ["0", "false", "off", "no", "FALSE", "No"]) {
    check(`bool: ${JSON.stringify(raw)} is false`, flag(raw, B_ON).values["fx.flagOn"] === false && !flag(raw, B_ON).diagnostics.length);
  }
  for (const raw of ["2", "enabled", "y", "-1"]) {
    const out = flag(raw, B_ON);
    check(`bool: ${JSON.stringify(raw)} is invalid and keeps the default`,
      out.values["fx.flagOn"] === true && same(codes(out.diagnostics), ["invalid:SCRIPTORIUM_FX_ON:process"]));
  }
  const tri = { ...B, key: "fx.tri", env: "SCRIPTORIUM_FX_TRI", aliases: ["REPORT_VIEWER_FX_TRI"], default: undefined };
  check("bool: a tri-state row with no default is undefined when unset",
    resolveConfig({ schema: [tri] }).values["fx.tri"] === undefined);
  check("bool: a settings boolean is taken as is",
    resolveConfig({ settings: { fx: { flag: true } }, schema: [{ ...B, sources: PFS }] }).values["fx.flag"] === true);
}

// --- (e) numbers ---------------------------------------------------------------
{
  const N = (zeroMeans, extra = {}) => ({ key: "fx.n", env: "SCRIPTORIUM_FX_N", aliases: ["REPORT_VIEWER_FX_N"], type: "int",
    default: 7, zeroMeans, scope: "tuning", sources: PFS, doc: "x", ...extra });
  const num = (row, raw) => resolveConfig({ processEnv: { SCRIPTORIUM_FX_N: raw }, schema: [row] });
  const table = [
    ["zeroMeans default: 0 is the default", N("default"), "0", 7, []],
    ["zeroMeans default: \"\" is the default", N("default"), "", 7, []],
    ["zeroMeans value: 0 is 0", N("value"), "0", 0, []],
    ["zeroMeans value: 0 below min clamps", N("value", { min: 2 }), "0", 2, ["clamped:SCRIPTORIUM_FX_N:process"]],
    ["zeroMeans unbounded: 0 stays 0 and skips min", N("unbounded", { min: 1, max: 16 }), "0", 0, []],
    ["unbounded: other values still clamp", N("unbounded", { min: 1, max: 16 }), "99", 16, ["clamped:SCRIPTORIUM_FX_N:process"]],
    ["above max clamps with a warning", N("default", { max: 10 }), "11", 10, ["clamped:SCRIPTORIUM_FX_N:process"]],
    ["below min clamps with a warning", N("default", { min: 5 }), "-3", 5, ["clamped:SCRIPTORIUM_FX_N:process"]],
    ["a negative passes without a min", N("default"), "-3", -3, []],
    ["a whole number in range", N("default", { min: 1, max: 10 }), "4", 4, []],
    ["leading zeros", N("default"), "007", 7, []],
    ["\"1.5\" is invalid (whole numbers only)", N("default"), "1.5", 7, ["invalid:SCRIPTORIUM_FX_N:process"]],
    ["\"1e3\" is invalid", N("default"), "1e3", 7, ["invalid:SCRIPTORIUM_FX_N:process"]],
    ["\"+5\" is invalid", N("default"), "+5", 7, ["invalid:SCRIPTORIUM_FX_N:process"]],
    ["\"abc\" is invalid", N("default"), "abc", 7, ["invalid:SCRIPTORIUM_FX_N:process"]],
    ["\"5 ms\" is invalid", N("default"), "5 ms", 7, ["invalid:SCRIPTORIUM_FX_N:process"]],
  ];
  for (const [label, row, raw, want, diags] of table) {
    const out = num(row, raw);
    check(`int: ${label}`, out.values["fx.n"] === want && same(codes(out.diagnostics), diags),
      `got ${out.values["fx.n"]} ${codes(out.diagnostics).join(" ")}`);
  }
  for (const type of ["ms", "bytes"]) {
    const out = num(N("default", { type }), "2.5");
    check(`${type}: a fraction is invalid too`, out.values["fx.n"] === 7 && out.diagnostics.length === 1);
  }
  const pct = num(N("default", { type: "pct", min: 0, max: 100 }), "12.5");
  check("pct: a decimal is allowed", pct.values["fx.n"] === 12.5 && !pct.diagnostics.length);
  const settingsInt = resolveConfig({ settings: { fx: { n: 3 } }, schema: [N("default")] });
  const settingsBad = resolveConfig({ settings: { fx: { n: 2.5 } }, schema: [N("default")] });
  check("int: a settings number is taken; a fractional one is invalid",
    settingsInt.values["fx.n"] === 3 && settingsBad.values["fx.n"] === 7 && same(codes(settingsBad.diagnostics), ["invalid:fx.n:settings"]));
  const E = { key: "fx.e", env: "SCRIPTORIUM_FX_E", aliases: ["REPORT_VIEWER_FX_E"], type: "enum", values: ["a", "b"], default: "a",
    scope: "test", sources: PF, doc: "x" };
  const en = (raw) => resolveConfig({ processEnv: { SCRIPTORIUM_FX_E: raw }, schema: [E] });
  check("enum: a listed value is taken; another is invalid", en("b").values["fx.e"] === "b" && en("c").values["fx.e"] === "a" &&
    same(codes(en("c").diagnostics), ["invalid:SCRIPTORIUM_FX_E:process"]));
  const L = { key: "fx.l", env: "SCRIPTORIUM_FX_L", aliases: ["REPORT_VIEWER_FX_L"], type: "list", separator: ",", scope: "test",
    sources: PF, doc: "x" };
  const list = resolveConfig({ processEnv: { SCRIPTORIUM_FX_L: " a, b ,,c " }, schema: [L] }).values["fx.l"];
  check("list: split on the separator, trimmed, empties dropped, frozen", same(list, ["a", "b", "c"]) && Object.isFrozen(list));
  const U = { key: "fx.u", env: "SCRIPTORIUM_FX_U", aliases: ["REPORT_VIEWER_FX_U"], type: "url", scope: "test", sources: PF, doc: "x" };
  const url = (raw) => resolveConfig({ processEnv: { SCRIPTORIUM_FX_U: raw }, schema: [U] });
  check("url: a URL is taken; a non-URL is invalid", url("http://127.0.0.1:9/x").values["fx.u"] === "http://127.0.0.1:9/x" &&
    url("not a url").values["fx.u"] === undefined && url("not a url").diagnostics.length === 1);
}

// --- (f) mirrorDemandHoldMs -------------------------------------------------------
// The truth rows from probe-config-env (f): every number <= 0 is the kill switch.
{
  const row = byEnv.get("SCRIPTORIUM_MIRROR_DEMAND_HOLD_MS");
  check("the MIRROR_DEMAND_HOLD_MS row parses with mirrorDemandHoldMs", row?.parse === mirrorDemandHoldMs);
  for (const [raw, want] of [
    ["0", 0], ["0.0", 0], [" 0", 0], ["00", 0], ["-5", 0],
    ["", 5000], [undefined, 5000], ["abc", 5000],
    ["100", 250], ["30000", 20000], ["1200", 1200], [" 800 ", 800],
    ["0 # off", 0], ["800 # ms", 800], ["# 0", 5000],
  ]) {
    const env = raw === undefined ? {} : { REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS: raw };
    const got = row ? resolveConfig({ processEnv: env, schema: [row] }).values[row.key] : NaN;
    check(`MIRROR_DEMAND_HOLD_MS=${JSON.stringify(raw)} resolves to ${want}`, got === want && mirrorDemandHoldMs(raw) === want,
      `loader ${got}, function ${mirrorDemandHoldMs(raw)}`);
  }
}

// --- (s) the browser scrollback row (5.20a, 5.20) ------------------------------
// server.js serves it as /api/config terminalScrollback and the three FE xterm
// sites read it with `?? 50000`, so it is always a whole number in range:
// D16's 20000 on a new install and 50000 under the legacy preset (5.20), either
// spelling, from the shell or an env file; a refused value is the preset's
// default with a warning, one out of range is clamped with a warning
// (screen.scrollback's way).
{
  const row = SCHEMA.find((schemaRow) => schemaRow.key === "terminal.browserScrollback");
  check("the browser scrollback row: SCRIPTORIUM_BROWSER_SCROLLBACK, an int, default 20000 (legacy 50000), 1000..200000, env or file",
    row?.env === "SCRIPTORIUM_BROWSER_SCROLLBACK" && same(row.aliases, ["REPORT_VIEWER_BROWSER_SCROLLBACK"]) && row.type === "int" &&
      row.default === 20_000 && row.legacyDefault === 50_000 && row.min === 1000 && row.max === 200_000 &&
      row.zeroMeans === "default" && same(row.sources, PF) && row.scope === "tuning",
    JSON.stringify(row));
  const at = (processEnv = {}, fileEnv = {}, preset) =>
    resolveConfig({ processEnv, fileEnv, schema: row ? [row] : [], mode: "probe", ...(preset ? { preset } : {}) });
  const C = "SCRIPTORIUM_BROWSER_SCROLLBACK";
  const L = "REPORT_VIEWER_BROWSER_SCROLLBACK";
  const table = [
    ["unset: 20000", at(), 20_000, "default", []],
    ["unset under the default preset: 20000", at({}, {}, "default"), 20_000, "default", []],
    ["unset under the legacy preset: 50000", at({}, {}, "legacy"), 50_000, "default", []],
    ["a value in range is served", at({ [C]: "24000" }), 24_000, "process", []],
    ["a value in range is served under the legacy preset too", at({ [C]: "24000" }, {}, "legacy"), 24_000, "process", []],
    ["the REPORT_VIEWER_ alias", at({ [L]: "30000" }), 30_000, "process", [`deprecated-alias:${L}:process`]],
    ["an env file line", at({}, { [C]: "12000" }), 12_000, "file", []],
    ["an env file line in the alias spelling", at({}, { [L]: "12000" }), 12_000, "file", [`deprecated-alias:${L}:file`]],
    ["the shell beats an env file", at({ [C]: "24000" }, { [C]: "12000" }), 24_000, "process", []],
    ["0 is the default", at({ [C]: "0" }), 20_000, "process", []],
    ["0 under the legacy preset is the legacy default", at({ [C]: "0" }, {}, "legacy"), 50_000, "process", []],
    ["\"\" is the default", at({ [C]: "" }), 20_000, "process", []],
    ["the floor", at({ [C]: "1000" }), 1000, "process", []],
    ["the ceiling", at({ [C]: "200000" }), 200_000, "process", []],
    ["below the floor clamps to 1000", at({ [C]: "500" }), 1000, "process", [`clamped:${C}:process`]],
    ["a negative clamps to 1000", at({ [C]: "-5" }), 1000, "process", [`clamped:${C}:process`]],
    ["above the ceiling clamps to 200000", at({ [C]: "5000000" }), 200_000, "process", [`clamped:${C}:process`]],
    ["\"lots\" is invalid: the default", at({ [C]: "lots" }), 20_000, "process", [`invalid:${C}:process`]],
    ["\"lots\" under the legacy preset: the legacy default", at({ [C]: "lots" }, {}, "legacy"), 50_000, "process", [`invalid:${C}:process`]],
    ["\"1.5e4\" is invalid: the default", at({ [C]: "1.5e4" }), 20_000, "process", [`invalid:${C}:process`]],
    ["\"20000.5\" is invalid: the default", at({ [C]: "20000.5" }), 20_000, "process", [`invalid:${C}:process`]],
    ["an invalid file line is the default", at({}, { [C]: "deep" }), 20_000, "file", [`invalid:${C}:file`]],
  ];
  for (const [label, out, want, source, diags] of table) {
    const value = out.values["terminal.browserScrollback"];
    check(`browser scrollback: ${label}`,
      value === want && Number.isInteger(value) && out.sources["terminal.browserScrollback"] === source && same(codes(out.diagnostics), diags),
      `got ${JSON.stringify(value)} from ${out.sources["terminal.browserScrollback"]} ${codes(out.diagnostics).join(" ")}`);
  }
}

// Mirror eviction (5.20): the two triggers are budget rows (0, off, under the
// legacy preset; 0 is off, not the default), and the seam is shell env only.
{
  const idle = SCHEMA.find((schemaRow) => schemaRow.key === "mirror.idleEvictMin");
  const budget = SCHEMA.find((schemaRow) => schemaRow.key === "mirror.budgetMb");
  const seam = SCHEMA.find((schemaRow) => schemaRow.key === "test.mirrorEvictMs");
  check("mirror eviction rows: SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN 30 (legacy 0) and SCRIPTORIUM_MIRROR_BUDGET_MB 512 (legacy 0), env or file",
    idle?.env === "SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN" && same(idle.aliases, ["REPORT_VIEWER_MIRROR_IDLE_EVICT_MIN"]) &&
      idle.type === "int" && idle.default === 30 && idle.legacyDefault === 0 && idle.zeroMeans === "value" && same(idle.sources, PF) &&
      budget?.env === "SCRIPTORIUM_MIRROR_BUDGET_MB" && same(budget.aliases, ["REPORT_VIEWER_MIRROR_BUDGET_MB"]) &&
      budget.type === "int" && budget.default === 512 && budget.legacyDefault === 0 && budget.zeroMeans === "value" &&
      same(budget.sources, PF),
    JSON.stringify({ idle, budget }));
  check("the mirror eviction seam: SCRIPTORIUM_TEST_MIRROR_EVICT_MS, scope test, shell env only",
    seam?.env === "SCRIPTORIUM_TEST_MIRROR_EVICT_MS" && same(seam.aliases, ["REPORT_VIEWER_TEST_MIRROR_EVICT_MS"]) &&
      seam.scope === "test" && same(seam.sources, ["process"]), JSON.stringify(seam));
  const at = (processEnv = {}, fileEnv = {}, preset) =>
    resolveConfig({ processEnv, fileEnv, schema: [idle, budget, seam].filter(Boolean), mode: "probe", ...(preset ? { preset } : {}) })
      .values;
  const table = [
    ["unset: 30 min and 512 MiB", at(), [30, 512, undefined]],
    ["unset under the legacy preset: both 0 (off)", at({}, {}, "legacy"), [0, 0, undefined]],
    ["0 is off, not the default", at({ SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "0", SCRIPTORIUM_MIRROR_BUDGET_MB: "0" }), [0, 0, undefined]],
    ["set under the legacy preset: the value", at({ SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN: "45", SCRIPTORIUM_MIRROR_BUDGET_MB: "256" }, {}, "legacy"),
      [45, 256, undefined]],
    ["an env file line", at({}, { REPORT_VIEWER_MIRROR_IDLE_EVICT_MIN: "10" }, "legacy"), [10, 0, undefined]],
    ["the seam from the shell, raised to 200", at({ SCRIPTORIUM_TEST_MIRROR_EVICT_MS: "50" }), [30, 512, 200]],
    ["the seam is never read from an env file", at({}, { SCRIPTORIUM_TEST_MIRROR_EVICT_MS: "1500" }), [30, 512, undefined]],
  ];
  for (const [label, values, [wantIdle, wantBudget, wantSeam]] of table) {
    const got = [values["mirror.idleEvictMin"], values["mirror.budgetMb"], values["test.mirrorEvictMs"]];
    check(`mirror eviction: ${label}`, same(got, [wantIdle, wantBudget, wantSeam]), JSON.stringify(got));
  }
}

// The HISTORY cache TTL seam (5.21): shell env only, a whole number of ms in
// setTimeout's range (the daemon's own --history-cache-ttl-ms range), else unset
// (no flag: the daemon's 30 s).
{
  const seam = SCHEMA.find((schemaRow) => schemaRow.key === "test.historyCacheTtlMs");
  const S = "SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS";
  check("the HISTORY cache TTL seam: SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS, scope test, shell env only, no default",
    seam?.env === S && same(seam.aliases, ["REPORT_VIEWER_TEST_HISTORY_CACHE_TTL_MS"]) && seam.type === "ms" &&
      seam.scope === "test" && same(seam.sources, ["process"]) && seam.default === undefined, JSON.stringify(seam));
  const at = (processEnv = {}, fileEnv = {}) => resolveConfig({ processEnv, fileEnv, schema: [seam].filter(Boolean), mode: "probe" });
  const table = [
    ["unset", at(), undefined, []],
    ["200", at({ [S]: "200" }), 200, []],
    ["the legacy spelling", at({ REPORT_VIEWER_TEST_HISTORY_CACHE_TTL_MS: "750" }), 750, ["deprecated-alias"]],
    ["1, the floor", at({ [S]: "1" }), 1, []],
    ["2^31-1, setTimeout's ceiling", at({ [S]: "2147483647" }), 2 ** 31 - 1, []],
    ["0 is invalid: unset", at({ [S]: "0" }), undefined, [`invalid:${S}:process`]],
    ["2^31 is invalid: unset", at({ [S]: "2147483648" }), undefined, [`invalid:${S}:process`]],
    ["\"1.5\" is invalid: unset", at({ [S]: "1.5" }), undefined, [`invalid:${S}:process`]],
    ["\"soon\" is invalid: unset", at({ [S]: "soon" }), undefined, [`invalid:${S}:process`]],
    ["never read from an env file", at({}, { [S]: "200" }), undefined, null],
  ];
  for (const [label, out, want, diags] of table) {
    const value = out.values["test.historyCacheTtlMs"];
    const got = codes(out.diagnostics).map((code) => (code.startsWith("deprecated-alias") ? "deprecated-alias" : code));
    check(`HISTORY cache TTL seam: ${label}`, value === want && (diags === null || same(got, diags)),
      `got ${JSON.stringify(value)} ${got.join(" ")}`);
  }
}

// --- (u) the FE auto-reload row and the asset salt seam (5.9) -------------------
// server.js serves fe.autoReload as /api/config autoReload: whether a hidden tab
// with no draft reloads itself after a restart (public/js/update-banner.js). D16:
// on for a new install, off under the legacy preset; either spelling, from the
// shell or an env file. test.assetSalt is a probe-mode seam (server.js reads it
// only on a probe instance off the default state dir), so never from a file.
{
  const row = SCHEMA.find((schemaRow) => schemaRow.key === "fe.autoReload");
  const seam = SCHEMA.find((schemaRow) => schemaRow.key === "test.assetSalt");
  check("the FE auto-reload row: SCRIPTORIUM_FE_AUTO_RELOAD, a bool, default true (legacy false), env or file, user scope",
    row?.env === "SCRIPTORIUM_FE_AUTO_RELOAD" && same(row.aliases, ["REPORT_VIEWER_FE_AUTO_RELOAD"]) && row.type === "bool" &&
      row.default === true && row.legacyDefault === false && same(row.sources, PF) && row.scope === "user",
    JSON.stringify(row));
  check("the asset salt seam: SCRIPTORIUM_TEST_ASSET_SALT, a string, scope test, shell env only, no default",
    seam?.env === "SCRIPTORIUM_TEST_ASSET_SALT" && same(seam.aliases, ["REPORT_VIEWER_TEST_ASSET_SALT"]) && seam.type === "string" &&
      seam.scope === "test" && same(seam.sources, ["process"]) && seam.default === undefined,
    JSON.stringify(seam));
  const at = (processEnv = {}, fileEnv = {}, preset) =>
    resolveConfig({ processEnv, fileEnv, schema: [row, seam].filter(Boolean), mode: "probe", ...(preset ? { preset } : {}) })
      .values;
  const C = "SCRIPTORIUM_FE_AUTO_RELOAD";
  const L = "REPORT_VIEWER_FE_AUTO_RELOAD";
  const table = [
    ["unset: on", at(), [true, undefined]],
    ["unset under the default preset: on", at({}, {}, "default"), [true, undefined]],
    ["unset under the legacy preset: off", at({}, {}, "legacy"), [false, undefined]],
    ["0 turns it off", at({ [C]: "0" }), [false, undefined]],
    ["1 under the legacy preset turns it on", at({ [C]: "1" }, {}, "legacy"), [true, undefined]],
    ["the REPORT_VIEWER_ alias", at({ [L]: "0" }), [false, undefined]],
    ["an env file line", at({}, { [C]: "0" }), [false, undefined]],
    ["an env file line under the legacy preset", at({}, { [L]: "1" }, "legacy"), [true, undefined]],
    ["the seam from the shell", at({ SCRIPTORIUM_TEST_ASSET_SALT: "salt-b" }), [true, "salt-b"]],
    ["the seam is never read from an env file", at({}, { SCRIPTORIUM_TEST_ASSET_SALT: "salt-b" }), [true, undefined]],
  ];
  for (const [label, values, want] of table) {
    const got = [values["fe.autoReload"], values["test.assetSalt"]];
    check(`FE auto-reload / asset salt: ${label}`, same(got, want), JSON.stringify(got));
  }
}

// --- (g) diagnostics -------------------------------------------------------------
{
  const ISO = { key: "fx.iso", env: "SCRIPTORIUM_FX_ISO", aliases: ["REPORT_VIEWER_FX_ISO"], type: "path", scope: "internal",
    sources: ["process"], isolation: true, doc: "x" };
  const GONE = { key: "removed.fx", env: "SCRIPTORIUM_FX_GONE", aliases: ["REPORT_VIEWER_FX_GONE"], removed: "it was deleted" };
  const W = { key: "wire.fx", env: "REPORT_VIEWER_FX_WIRE", aliases: [], type: "string", scope: "internal", wire: true, doc: "x" };
  // A wire row spelled SCRIPTORIUM_ from the start (2.13's API_TOKEN_HEADER).
  const WC = { key: "wire.fxc", env: "SCRIPTORIUM_FX_CWIRE", aliases: [], type: "path", scope: "internal", wire: true, doc: "x" };
  const schema = [...FX, ISO, GONE, W, WC];
  check("diagnostic fixtures are well formed", schemaProblems(schema).length === 0, schemaProblems(schema).join("; "));
  const out = resolveConfig({
    processEnv: {
      SCRIPTORIUM_FX_STR: "canon-value", REPORT_VIEWER_FX_STR: "legacy-value", // conflict: the canonical spelling wins
      REPORT_VIEWER_FX_NS: "alias-value", // deprecated-alias
      SCRIPTORIUM_NOPE: "x", REPORT_VIEWER_ALSO_NOPE: "x", NOPE_UNPREFIXED: "x", SCRIPTORIUM_: "x", // unknown (prefixed only)
      REPORT_VIEWER_FX_GONE: "1", // removed
      REPORT_VIEWER_FX_WIRE: "inherited", // a wire name: ignored
      SCRIPTORIUM_FX_WIRE: "", // ...and its canonical twin, which the fold folds into it
      SCRIPTORIUM_FX_CWIRE: "/inherited", // a SCRIPTORIUM_ wire name...
      REPORT_VIEWER_FX_CWIRE: "/inherited", // ...and its fold in a server started from an app terminal
      SCRIPTORIUM_FX_ISO: "/same", REPORT_VIEWER_FX_ISO: "/same", // an isolation pair that agrees: fine
    },
    fileEnv: { SCRIPTORIUM_FX_SO: "file-value", SCRIPTORIUM_FILE_NOPE: "x" },
    schema,
    mode: "primary",
  });
  const setTwin = resolveConfig({ processEnv: { SCRIPTORIUM_FX_WIRE: "/set" }, fileEnv: { SCRIPTORIUM_FX_WIRE: "/set" }, schema, mode: "primary" });
  check("a wire name's twin is ignored only blank; set, it stays unknown in either layer (a misnamed input)",
    same(codes(setTwin.diagnostics).sort(), ["unknown:SCRIPTORIUM_FX_WIRE:file", "unknown:SCRIPTORIUM_FX_WIRE:process"]),
    codes(setTwin.diagnostics).join(" "));
  const legacyOfCanonWire = resolveConfig({ processEnv: { REPORT_VIEWER_FX_WIRE: "", SCRIPTORIUM_FX_WIRE: "/set" }, schema, mode: "primary" });
  check("a SCRIPTORIUM_ wire name's folded REPORT_VIEWER_ twin is ignored set (a REPORT_VIEWER_ wire row's set twin is not)",
    !codes(out.diagnostics).some((c) => c.includes("FX_CWIRE"))
      && same(codes(legacyOfCanonWire.diagnostics), ["unknown:SCRIPTORIUM_FX_WIRE:process"]),
    `${codes(out.diagnostics).join(" ")} | ${codes(legacyOfCanonWire.diagnostics).join(" ")}`);
  check("conflict: the canonical spelling wins; the diagnostic names the spelling that lost and the winner",
    out.values["fx.str"] === "canon-value"
      && out.diagnostics.find((d) => d.code === "conflict")?.reason === "overridden by SCRIPTORIUM_FX_STR");
  const want = [
    "conflict:REPORT_VIEWER_FX_STR:process",
    "deprecated-alias:REPORT_VIEWER_FX_ISO:process",
    "deprecated-alias:REPORT_VIEWER_FX_NS:process",
    "deprecated-alias:REPORT_VIEWER_FX_STR:process",
    "file-forbidden:SCRIPTORIUM_FX_SO:file",
    "removed:REPORT_VIEWER_FX_GONE:process",
    "unknown:REPORT_VIEWER_ALSO_NOPE:process",
    "unknown:SCRIPTORIUM_FILE_NOPE:file",
    "unknown:SCRIPTORIUM_NOPE:process",
  ];
  check("each diagnostic code, exactly (unprefixed, bare-prefix and wire names raise none)",
    same(codes(out.diagnostics), want), codes(out.diagnostics).join(" "));
  const removed = out.diagnostics.find((d) => d.code === "removed");
  check("a removed name carries its one-line reason and a key", removed?.reason === "it was deleted" && removed?.key === "removed.fx");
  check("diagnostics are {level, code, key, env, source} (+ a removed reason)",
    out.diagnostics.every((d) => ["level", "code", "key", "env", "source"].every((f) => f in d) &&
      Object.keys(d).every((f) => ["level", "code", "key", "env", "source", "reason"].includes(f))));
  check("levels: deprecated-alias is info, the rest warn",
    out.diagnostics.every((d) => d.level === (d.code === "deprecated-alias" ? "info" : "warn")));
  const text = JSON.stringify(out.diagnostics) + diagnosticLines(out.diagnostics).join("\n");
  check("no diagnostic or log line carries a value", !/canon-value|legacy-value|alias-value|file-value|inherited|\/same/.test(text));
  const lines = diagnosticLines(out.diagnostics);
  check("log lines: deprecated-alias aggregates into one info line, the rest one line each",
    lines.filter((l) => /deprecated-alias/.test(l)).length === 1 && lines.some((l) => /3 deprecated REPORT_VIEWER_\* names/.test(l)) &&
    lines.length === want.length - 3 + 1 && lines.every((l) => l.startsWith("[config] ")), lines.join(" | "));
  let threw = null;
  try {
    resolveConfig({ processEnv: { SCRIPTORIUM_FX_ISO: "/secret-a", REPORT_VIEWER_FX_ISO: "/secret-b" }, schema, mode: "dev" });
  } catch (error) {
    threw = error;
  }
  check("an isolation conflict throws, naming both spellings and no value",
    threw && /SCRIPTORIUM_FX_ISO vs REPORT_VIEWER_FX_ISO/.test(threw.message) && !/secret-a|secret-b/.test(threw.message),
    threw?.message);
  let fileThrew = null;
  try {
    resolveConfig({ fileEnv: { SCRIPTORIUM_FX_ISO: "/a", REPORT_VIEWER_FX_ISO: "/b" }, schema: [{ ...ISO, sources: PF }] });
  } catch (error) {
    fileThrew = error;
  }
  check("an isolation conflict in the file layer throws too", fileThrew && /an env file/.test(fileThrew.message), fileThrew?.message);
  const isoRows = SCHEMA.filter((row) => row.isolation).map((row) => row.env.replace(/^SCRIPTORIUM_/, "")).sort();
  // 2.6b removed SLACK_ENV_FILE's row (Connect writes the state dir's secrets.json).
  // 2.11 swapped ALLOW_LIVE_SLACK for DEV_ALLOW_UPSTREAM and added the
  // test-scope TEST_ASSUME_CLONE (a differing pair would flip the mode).
  check("the real isolation rows are phase 1's isolation keys (2.11: DEV_ALLOW_UPSTREAM, TEST_ASSUME_CLONE)",
    same(isoRows, ["BIN_DIR_OVERRIDE", "DEV_ALLOW_UPSTREAM", "ENV_FILES", "LEAK_SWEEP", "MODE", "STATE_DIR",
      "TEST_ASSUME_CLONE", "WHATSAPP", "WORKTREES_ROOT"]), isoRows.join(" "));
}

// --- (h) aliases, removed keys, binary overrides ---------------------------------
const sampleFor = (row) => {
  switch (row.type) {
    case "bool": return "1";
    case "int": case "ms": case "bytes": case "pct": return String(Number.isFinite(row.default) ? row.default : row.min ?? 1);
    case "enum": return row.values[0];
    case "url": return "http://127.0.0.1:9/x";
    case "list": return "a";
    case "path": return "/tmp/fx";
    default: return "fx";
  }
};
{
  let ok = 0;
  const bad = [];
  for (const row of SCHEMA) {
    if (row.wire || row.removed) continue;
    for (const name of rowSpellings(row)) {
      const out = resolveConfig({ processEnv: { [name]: sampleFor(row) }, schema: SCHEMA, mode: "primary" });
      const diag = out.diagnostics.filter((d) => d.code !== "deprecated-alias");
      if (out.sources[row.key] === "process" && !diag.length) ok += 1;
      else bad.push(`${name}->${row.key} (${out.sources[row.key]} ${codes(diag).join(" ")})`);
    }
  }
  check(`every spelling of every input row resolves that row (${ok} spellings)`, bad.length === 0, bad.slice(0, 8).join("; "));
  const implied = SCHEMA.filter((row) => !row.wire && !row.removed)
    .flatMap((row) => (row.aliases || []).filter((a) => a.startsWith("REPORT_VIEWER_")).map((a) => [row, a.replace(/^REPORT_VIEWER_/, "SCRIPTORIUM_")]));
  check(`every REPORT_VIEWER_ alias's implied SCRIPTORIUM_ spelling is a spelling (${implied.length})`,
    implied.every(([row, name]) => rowSpellings(row).includes(name)));
  const alias = resolveConfig({ processEnv: { REPORT_VIEWER_PTYHOST_BUFFER_BYTES: "4096" }, schema: SCHEMA, mode: "primary" });
  const bufferKey = byEnv.get("SCRIPTORIUM_PTYHOST_BUFFER_BYTES")?.key;
  check("a legacy alias resolves its row, with one deprecated-alias info",
    alias.values[bufferKey] === 4096 && same(codes(alias.diagnostics), ["deprecated-alias:REPORT_VIEWER_PTYHOST_BUFFER_BYTES:process"]));
  const canon = resolveConfig({ processEnv: { SCRIPTORIUM_PTYHOST_BUFFER_BYTES: "4096" }, schema: SCHEMA, mode: "primary" });
  check("the canonical spelling raises no diagnostic", canon.values[bufferKey] === 4096 && canon.diagnostics.length === 0);

  const gone = resolveConfig({ processEnv: { REPORT_VIEWER_WORKSPACES: "0" }, fileEnv: { SCRIPTORIUM_DOORDASH: "1" }, schema: SCHEMA });
  check("removed keys (REPORT_VIEWER_WORKSPACES, the DoorDash flag) raise removed with a reason",
    same(codes(gone.diagnostics), ["removed:REPORT_VIEWER_WORKSPACES:process", "removed:SCRIPTORIUM_DOORDASH:file"]) &&
    gone.diagnostics.every((d) => d.reason) && !("removed.workspaces" in gone.values));
  // 2.6b: the Connect env files are gone (Connect writes STATE_DIR/secrets.json).
  const connectFiles = resolveConfig({
    processEnv: { REPORT_VIEWER_SLACK_ENV_FILE: "/fx/slack.env.local" },
    fileEnv: { SCRIPTORIUM_ENV_LOCAL_FILE: "/fx/app.env.local" },
    schema: SCHEMA,
  });
  check("2.6b: SLACK_ENV_FILE and ENV_LOCAL_FILE are removed rows: setting either raises removed with the secrets.json reason",
    same(codes(connectFiles.diagnostics), ["removed:REPORT_VIEWER_SLACK_ENV_FILE:process", "removed:SCRIPTORIUM_ENV_LOCAL_FILE:file"]) &&
    connectFiles.diagnostics.every((d) => /secrets\.json/.test(d.reason || "")) &&
    !SCHEMA.some((row) => ["slack.envFile", "instance.envLocalFile"].includes(row.key)),
    codes(connectFiles.diagnostics).join(" "));
  // The Linear seam (2.6b) only ever names this machine: anything else is
  // invalid, so ignored (no value, so the server keeps api.linear.app).
  const linearUrl = (raw, layer = "processEnv") => {
    const res = resolveConfig({ [layer]: { SCRIPTORIUM_LINEAR_API_URL: raw }, schema: SCHEMA, mode: "primary" });
    return { value: res.values["linear.apiUrl"], codes: codes(res.diagnostics) };
  };
  const loopbackOk = ["http://127.0.0.1:4567/graphql", "https://localhost/graphql", "http://[::1]:9/graphql"]
    .filter((raw) => linearUrl(raw).value !== raw || linearUrl(raw).codes.length);
  check("SCRIPTORIUM_LINEAR_API_URL: a loopback http(s) URL (127.0.0.1, localhost, [::1]) resolves as given",
    loopbackOk.length === 0, loopbackOk.join(" "));
  const notLoopback = ["https://api.linear.app/graphql", "http://127.0.0.2/graphql", "http://user:pw@127.0.0.1/graphql",
    "ftp://127.0.0.1/graphql", "http://localhost.example.com/graphql", "not a url"]
    .filter((raw) => linearUrl(raw).value !== undefined || !same(linearUrl(raw).codes, ["invalid:SCRIPTORIUM_LINEAR_API_URL:process"]));
  check("SCRIPTORIUM_LINEAR_API_URL: any other value is invalid and resolves to nothing",
    notLoopback.length === 0, notLoopback.join(" "));
  const fileUrl = linearUrl("https://api.linear.app/graphql", "fileEnv");
  check("SCRIPTORIUM_LINEAR_API_URL: a non-loopback env-file line is invalid too",
    fileUrl.value === undefined && same(fileUrl.codes, ["invalid:SCRIPTORIUM_LINEAR_API_URL:file"]), fileUrl.codes.join(" "));
  // 4.14: dtach hosting is gone; its binary path and the ptyhost kill switch are removed rows.
  const dtachGone = resolveConfig({ processEnv: { REPORT_VIEWER_DTACH: "/fx/dtach" }, fileEnv: { SCRIPTORIUM_PTYHOST: "0" }, schema: SCHEMA, mode: "primary" });
  check("4.14: SCRIPTORIUM_DTACH and SCRIPTORIUM_PTYHOST are removed rows: setting either is one removed warn (\"ignored: dtach hosting was removed\"), no value",
    same(codes(dtachGone.diagnostics), ["removed:REPORT_VIEWER_DTACH:process", "removed:SCRIPTORIUM_PTYHOST:file"])
      && dtachGone.diagnostics.every((d) => d.level === "warn" && /^ignored: dtach hosting was removed/.test(d.reason || ""))
      && byEnv.get("SCRIPTORIUM_DTACH")?.key === "removed.dtach" && byEnv.get("SCRIPTORIUM_PTYHOST")?.key === "removed.ptyhost"
      && !SCHEMA.some((row) => ["terminal.dtachPath", "ptyhost.enabled"].includes(row.key))
      && !("removed.dtach" in dtachGone.values) && !("removed.ptyhost" in dtachGone.values),
    JSON.stringify(dtachGone.diagnostics));
  check("REPORT_VIEWER_MAX_MERGE_RETRIES keeps a 0 (zeroMeans value)", byEnv.get("SCRIPTORIUM_MAX_MERGE_RETRIES")?.zeroMeans === "value");
  check("REPORT_VIEWER_MIRROR_SEED_CONCURRENCY's 0 is unbounded", byEnv.get("SCRIPTORIUM_MIRROR_SEED_CONCURRENCY")?.zeroMeans === "unbounded");
  // Rows whose "" or out-of-range value means something specific today.
  const one = (env, raw) => {
    const row = byEnv.get(env);
    const res = resolveConfig({ processEnv: { [env]: raw }, schema: SCHEMA, mode: "primary" });
    return { value: res.values[row?.key], codes: codes(res.diagnostics) };
  };
  check("REPORT_VIEWER_AGENT_SEARCH_DIRS=\"\" is no dirs, as today (emptyMeans value)",
    same(one("SCRIPTORIUM_AGENT_SEARCH_DIRS", "").value, []) && one("SCRIPTORIUM_AGENT_SEARCH_DIRS", "/a:/b").value.join(",") === "/a,/b");
  check("REPORT_VIEWER_NOTIF_OS_SOUND=\"\" is silent, unset is Glass, as today",
    one("SCRIPTORIUM_NOTIF_OS_SOUND", "").value === "" &&
    resolveConfig({ processEnv: {}, schema: SCHEMA }).values[byEnv.get("SCRIPTORIUM_NOTIF_OS_SOUND")?.key] === "Glass");
  const drop = [
    ["SCRIPTORIUM_AGENT_FINISH_DEBOUNCE_MS", "-5", 8000], ["SCRIPTORIUM_AGENT_FINISH_DEBOUNCE_MS", "0", 0],
    ["SCRIPTORIUM_AI_HISTORY_RECALL_MS", "50", 1000], ["SCRIPTORIUM_AI_HISTORY_RECALL_MS", "150", 150],
    ["SCRIPTORIUM_LOCK_WAIT_MS", "-1", 15000], ["SCRIPTORIUM_LOCK_WAIT_MS", "0", 0],
  ];
  drop.push(["SCRIPTORIUM_TEST_REVIEW_HIBERNATE_MS", "-1", undefined], ["SCRIPTORIUM_TEST_REVIEW_HIBERNATE_MS", "100", 200],
    ["SCRIPTORIUM_TEST_REVIEW_HIBERNATE_MS", "900", 900]);
  const dropBad = drop.filter(([env, raw, want]) => one(env, raw).value !== want).map(([env, raw]) => `${env}=${raw} -> ${one(env, raw).value}`);
  check("an out-of-range value on a wholeAtLeast row is the default (as today), not a clamp", dropBad.length === 0, dropBad.join("; "));
  const recall0 = one("SCRIPTORIUM_AI_HISTORY_RECALL_MS", "0");
  check("a parse row's zeroMeans default still applies: AI_HISTORY_RECALL_MS=0 is 1000 with no diagnostic",
    recall0.value === 1000 && recall0.codes.length === 0, recall0.codes.join(" "));
  const emptyZero = ["SCRIPTORIUM_REQUESTS_REAP_MS", "SCRIPTORIUM_REQUESTS_REAP_IDLE_MS", "SCRIPTORIUM_NOTIF_DEGRADED_GRACE_MS",
    "SCRIPTORIUM_NOTIF_WAKE_SETTLE_MS", "SCRIPTORIUM_AGENT_FINISH_DEBOUNCE_MS", "SCRIPTORIUM_CURSOR_TURN_SETTLE_MS",
  ].filter((env) => one(env, "").value !== 0);
  check("\"\" is 0 on the rows where today's Number(\"\") is 0 (emptyMeans value)", emptyZero.length === 0, emptyZero.join(" "));
  const usageUrl = resolveConfig({ processEnv: {}, schema: SCHEMA }).values["integrations.claudeUsage.url"];
  check("CLAUDE_USAGE_URL has no default: set vs unset is the isolated-instance gate", usageUrl === undefined);
  const binaries = [
    [{ REPORT_VIEWER_REAL_CLAUDE: "", REPORT_VIEWER_CLAUDE_PATH: "/fx/claude" }, "agents.claudePath", "/fx/claude"],
    [{ SCRIPTORIUM_CODEX_PATH: "", REPORT_VIEWER_REAL_CODEX: "/fx/codex" }, "agents.codexPath", "/fx/codex"],
    [{ REPORT_VIEWER_REAL_AGENT: "" }, "agents.agentPath", undefined],
  ].filter(([env, key, want]) => resolveConfig({ processEnv: env, schema: SCHEMA }).values[key] !== want);
  check("an empty agent-binary override counts as unset, as capabilities.js reads it today", binaries.length === 0,
    binaries.map(([env, key]) => key).join(" "));

  // capabilities.js tries REAL_CLAUDE, CLAUDE_PATH, CLAUDE_BIN in that order; the
  // canonical name goes first and the aliases keep that order.
  check("agents.claudePath spellings: canonical first, then the aliases in capabilities.js's order",
    rowSpellings(SCHEMA.find((row) => row.key === "agents.claudePath")).join(" ") ===
      "SCRIPTORIUM_CLAUDE_PATH SCRIPTORIUM_REAL_CLAUDE REPORT_VIEWER_REAL_CLAUDE REPORT_VIEWER_CLAUDE_PATH " +
      "SCRIPTORIUM_CLAUDE_BIN REPORT_VIEWER_CLAUDE_BIN");
  const claude = resolveConfig({ processEnv: { REPORT_VIEWER_REAL_CLAUDE: "/opt/fx/claude" }, schema: SCHEMA, mode: "primary" });
  check("a REPORT_VIEWER_REAL_CLAUDE override resolves to agents.claudePath (what REAL_CLAUDE_PATH is built from)",
    claude.values["agents.claudePath"] === "/opt/fx/claude" && claude.sources["agents.claudePath"] === "process");
  for (const [key, wire] of [["agents.claudePath", "REPORT_VIEWER_REAL_CLAUDE"], ["agents.codexPath", "REPORT_VIEWER_REAL_CODEX"],
    ["agents.agentPath", "REPORT_VIEWER_REAL_AGENT"]]) {
    check(`${key} is exported to shells as ${wire}`, SCHEMA.find((row) => row.key === key)?.exportAs === wire);
  }
  const secrets = SCHEMA.filter((row) => row.secret && !row.wire).flatMap((row) => [row.env, ...row.aliases]).sort();
  check("the secret rows spell exactly the 11 credential names (phase 0's list, pinned here as a literal)",
    same(secrets, [...CREDENTIAL_NAMES].sort()), secrets.join(" "));
  // 2.6a: every worktree symlinks the owner's .env.local, so only the primary
  // may read a credential line from it.
  const credentialRows = SCHEMA.filter((row) => row.secret && !row.wire && !row.removed);
  const notPrimaryOnly = credentialRows.filter((row) => !same(row.fileModes, ["primary"]))
    .map((row) => `${row.key}:${JSON.stringify(row.fileModes)}`);
  check(`every credential row (secret, not wire) has fileModes exactly ["primary"] (${credentialRows.length} rows)`,
    credentialRows.length > 0 && notPrimaryOnly.length === 0, notPrimaryOnly.join(" "));
  const shellOnly = SCHEMA.filter((row) => !row.wire && !row.removed && !row.sources.includes("file"))
    .map((row) => row.env).sort();
  // ENV_FILES too (it names the files, so no file can set it), dev.sh's own
  // DEV_SLACK_SOCKET (dev.sh reads its shell, never .env.local), 4.9's
  // LOG_LEVEL (a file line would silence the info lines probe servers parse),
  // AGENT_STATE (4.26: shell or settings, read once at boot; a file line is
  // ignored), 4.10's two process seam flags (a file line would arm a seam that
  // ends the process), 4.13's TEST_DTACH_PROBE_DELAY_MS (a probe-mode seam:
  // a file line would delay the live install's legacy probes), 5.14's
  // TEST_RETENTION_HOLD_MS, 5.22's TEST_IDLE_HIBERNATE_MS, 5.12's
  // TEST_PTYHOST_HELLO_V, 5.20's TEST_MIRROR_EVICT_MS, 5.9's TEST_ASSET_SALT and
  // 5.21's TEST_HISTORY_CACHE_TTL_MS (the same kind of probe-mode seam), and 4.11's
  // LOG_MAX_BYTES (shell or settings, like LOG_LEVEL: the service log's cap is
  // the service's, not the checkout's).
  // 2.11: the six (STATE_DIR, MODE, LEAK_SWEEP, DEV_ALLOW_UPSTREAM and the two
  // agent safety flags; WHATSAPP and REQUESTS are file-sourced on the primary
  // only) and TEST_ASSUME_CLONE (a file line would make every worktree boot
  // the primary). 5.6: NODE_V8_COVERAGE (Node reads it from its own env only).
  // 2.3c: npm run update's seams (scripts/update.sh reads them, never a file).
  check("the shell-env-only rows are NODE_V8_COVERAGE, PORT, the six (STATE_DIR … AGENT_RESUME_ASSUME_YOLO), ENV_FILES, DEV_SLACK_SOCKET, LOG_LEVEL, LOG_MAX_BYTES, AGENT_STATE, the process seams, TEST_ASSUME_CLONE, TEST_DTACH_PROBE_DELAY_MS, TEST_RETENTION_HOLD_MS, TEST_IDLE_HIBERNATE_MS, TEST_PTYHOST_HELLO_V, TEST_MIRROR_EVICT_MS, TEST_ASSET_SALT, TEST_HISTORY_CACHE_TTL_MS and the update seams UPDATE_NPM and UPDATE_RESTART",
    same(shellOnly, ["NODE_V8_COVERAGE", "PORT", "SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO", "SCRIPTORIUM_AGENT_STATE", "SCRIPTORIUM_DEV_ALLOW_UPSTREAM",
      "SCRIPTORIUM_DEV_SLACK_SOCKET",
      "SCRIPTORIUM_ENV_FILES",
      "SCRIPTORIUM_LEAK_SWEEP", "SCRIPTORIUM_LOG_LEVEL", "SCRIPTORIUM_LOG_MAX_BYTES", "SCRIPTORIUM_MODE", "SCRIPTORIUM_REVIEWS_CODEX_BYPASS",
      "SCRIPTORIUM_STATE_DIR", "SCRIPTORIUM_TEST_ASSET_SALT", "SCRIPTORIUM_TEST_ASSUME_CLONE", "SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS",
      "SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS", "SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS", "SCRIPTORIUM_TEST_MIRROR_EVICT_MS",
      "SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT",
      "SCRIPTORIUM_TEST_PROCESS_SEAMS", "SCRIPTORIUM_TEST_PTYHOST_HELLO_V", "SCRIPTORIUM_TEST_RETENTION_HOLD_MS",
      "SCRIPTORIUM_UPDATE_NPM", "SCRIPTORIUM_UPDATE_RESTART"]), shellOnly.join(" "));
  // 2.11: every integrations.* row a file may set is read from it on the
  // primary only (the shared .env.local is the primary's).
  // Their probe seams (scope test: fixtures, logs, fake binaries) stay
  // readable anywhere.
  const integrationRows = SCHEMA.filter((row) => !row.removed && row.scope === "integration" &&
    String(row.key).startsWith("integrations.") && row.sources.includes("file"));
  const integrationNotPrimary = integrationRows.filter((row) => !same(row.fileModes, ["primary"])).map((row) => row.key);
  check(`every file-sourced integration-scope integrations.* row has fileModes exactly ["primary"] (${integrationRows.length} rows)`,
    integrationRows.length >= 20 && integrationNotPrimary.length === 0, integrationNotPrimary.join(" "));
  const externals = SCHEMA.filter((row) => row.external).map((row) => row.env);
  check("the external names include the OS and tool names 2.4a always passes",
    ["HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "PATH", "LANG", "CODEX_HOME", "CODEX_SQLITE_HOME", "CLAUDE_CONFIG_DIR",
      "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"].every((n) => externals.includes(n)));
  // 2.4a: a passTo row reaches that purpose's children even from an env file
  // (config/child-env.js): the tool dirs, for the tool children, and (5.6) a
  // coverage run's NODE_V8_COVERAGE, stripped from every other child but kept
  // for a server this one boots.
  const passTo = SCHEMA.filter((row) => row.passTo).map((row) => `${row.env}:${row.passTo.join(",")}`).sort();
  check("passTo (2.4a): exactly the four external tool dirs, each to the tool children, and NODE_V8_COVERAGE to server-boot (5.6), none secret",
    same(passTo, ["CLAUDE_CONFIG_DIR:tool", "CLAUDE_SECURESTORAGE_CONFIG_DIR:tool", "CODEX_HOME:tool", "CODEX_SQLITE_HOME:tool", "NODE_V8_COVERAGE:server-boot"]) &&
      SCHEMA.filter((row) => row.passTo).every((row) => (row.external === true || row.env === "NODE_V8_COVERAGE") && !row.secret), passTo.join(" "));
  const passEnvRow = SCHEMA.find((row) => row.key === "terminal.passEnv");
  check("terminal.passEnv (2.4a): a user list row, SCRIPTORIUM_TERMINAL_PASS_ENV, comma-separated, empty by default, never secret",
    passEnvRow?.env === "SCRIPTORIUM_TERMINAL_PASS_ENV" && same(passEnvRow.aliases, ["REPORT_VIEWER_TERMINAL_PASS_ENV"]) &&
      passEnvRow.type === "list" && passEnvRow.separator === "," && same(passEnvRow.default, []) && passEnvRow.scope === "user" &&
      !passEnvRow.secret && !passEnvRow.exportAs);
  check("ptyhost.testLegacyInputWriter is no longer exported to children (2.4a: the daemon gets an argv flag)",
    !SCHEMA.find((row) => row.key === "ptyhost.testLegacyInputWriter")?.exportAs);
  // Today .env.local fills any unset name, the tool dirs included.
  const toolFile = resolveConfig({ fileEnv: { CODEX_HOME: "/fx/codex" }, schema: SCHEMA, mode: "primary" });
  check("an external tool dir set in an env file resolves from the file, as today",
    toolFile.values["tools.codexHome"] === "/fx/codex" && toolFile.sources["tools.codexHome"] === "file" &&
    !toolFile.diagnostics.length, codes(toolFile.diagnostics).join(" "));
}

// --- (i) config/env.js -------------------------------------------------------------
{
  // A probe started from an app terminal inherits REPORT_VIEWER_REAL_CLAUDE (a
  // wire export); clear every agents.claudePath spelling for this section.
  const claudeRow = SCHEMA.find((row) => row.key === "agents.claudePath");
  const savedEnv = Object.fromEntries(rowSpellings(claudeRow).map((name) => [name, process.env[name]]));
  for (const name of Object.keys(savedEnv)) delete process.env[name];
  process.env.REPORT_VIEWER_REAL_CLAUDE = "/opt/fx/before";
  const env = await import("../config/env.js?probe=1");
  check("readRow before any install resolves the row from process.env", env.readRow("agents.claudePath") === "/opt/fx/before");
  process.env.REPORT_VIEWER_REAL_CLAUDE = "/opt/fx/live";
  check("before a capture, rawEnv() follows process.env", env.readRow("agents.claudePath") === "/opt/fx/live" &&
    env.rawEnv().REPORT_VIEWER_REAL_CLAUDE === "/opt/fx/live" && Object.isFrozen(env.rawEnv()));
  env.captureRawEnv({ REPORT_VIEWER_REAL_CLAUDE: "/opt/fx/snapshot" });
  process.env.REPORT_VIEWER_REAL_CLAUDE = "/opt/fx/after";
  check("after captureRawEnv, readRow reads the snapshot, not later process.env writes",
    env.readRow("agents.claudePath") === "/opt/fx/snapshot" && env.rawEnv().REPORT_VIEWER_REAL_CLAUDE === "/opt/fx/snapshot");
  const resolved = resolveConfig({ processEnv: { SCRIPTORIUM_CLAUDE_PATH: "/opt/fx/installed" }, schema: SCHEMA, mode: "primary" });
  check("isResolvedInstalled is false before the install", env.isResolvedInstalled() === false);
  env.installResolved(resolved.values);
  check("after installResolved, readRow returns the installed value", env.readRow("agents.claudePath") === "/opt/fx/installed" &&
    env.isResolvedInstalled() === true);
  let twice = false;
  try {
    env.installResolved(resolved.values);
  } catch {
    twice = true;
  }
  check("installResolved runs once", twice);
  let unknownKey = false;
  try {
    env.readRow("no.such.key");
  } catch {
    unknownKey = true;
  }
  check("readRow of a key with no input row throws", unknownKey);
  // readRowText (2.5a, server.js featureReport's reasons): the row as config.js's
  // ENV (envView) holds it, before and after an install, for every input row.
  const textEnv = { SCRIPTORIUM_AGENT_FORK: "off", SCRIPTORIUM_TASKS: "yes", SCRIPTORIUM_LEAK_KILL: "",
    SCRIPTORIUM_SLEEP_INHIBITOR: "1", SCRIPTORIUM_REQUESTS: "maybe", SCRIPTORIUM_PR_REVIEWS: "1" };
  const textResolved = resolveConfig({ processEnv: textEnv, schema: SCHEMA, mode: "probe" });
  const textView = envView(SCHEMA, textResolved);
  const inputRows = SCHEMA.filter((row) => !row.wire && !row.removed && !row.secret);
  const viewText = (row) => {
    const spelling = textResolved.spellings[row.key];
    const name = spelling ? spelling.name.replace(/^SCRIPTORIUM_/, "REPORT_VIEWER_") : row.env.replace(/^SCRIPTORIUM_/, "REPORT_VIEWER_");
    return textView[name];
  };
  const before = await import("../config/env.js?probe=text");
  before.captureRawEnv(textEnv);
  const uninstalledMiss = inputRows.filter((row) => before.readRowText(row.key) !== viewText(row)).map((row) => row.key);
  check("readRowText before an install: each row's envView text from the raw env", !uninstalledMiss.length,
    uninstalledMiss.join(", "));
  const after = await import("../config/env.js?probe=text-installed");
  after.installResolved(textResolved.values, textResolved);
  const installedMiss = inputRows.filter((row) => after.readRowText(row.key) !== viewText(row)).map((row) => row.key);
  check("readRowText after an install: each row's envView text", !installedMiss.length, installedMiss.join(", "));
  check("readRowText: a bool word is 1/0, a refused value its default's text, empty \"\", unset undefined, an enum its value",
    after.readRowText("agents.fork.enabled") === "0" && after.readRowText("features.tasks") === "1" &&
    after.readRowText("integrations.requests.enabled") === "0" && after.readRowText("host.leakKill") === "" &&
    after.readRowText("host.sleepInhibitor") === "ac" && after.readRowText("integrations.prReviews.enabled") === "1" &&
    after.readRowText("integrations.wechat.enabled") === undefined,
    JSON.stringify(["agents.fork.enabled", "features.tasks", "integrations.requests.enabled", "host.leakKill",
      "host.sleepInhibitor", "integrations.wechat.enabled"].map((key) => after.readRowText(key))));
  const credential = SCHEMA.find((row) => row.secret && !row.wire && !row.removed);
  let credentialThrows = false;
  try {
    after.readRowText(credential.key);
  } catch {
    credentialThrows = true;
  }
  check("readRowText refuses a credential row", credentialThrows, credential.key);
  // readRowOrigin (3.3, the plugin host's config adapter): the loader's source
  // and the env name it read, before and after an install, for every input row.
  const originOf = (row) => JSON.stringify({
    source: textResolved.sources[row.key] ?? "none", spelling: textResolved.spellings[row.key]?.name ?? null,
  });
  const originMiss = (mod) => inputRows.filter((row) => JSON.stringify(mod.readRowOrigin(row.key)) !== originOf(row)).map((row) => row.key);
  check("readRowOrigin before an install: each row's loader source and spelling from the raw env", !originMiss(before).length,
    originMiss(before).join(", "));
  check("readRowOrigin after an install: each row's installed source and spelling", !originMiss(after).length,
    originMiss(after).join(", "));
  check("readRowOrigin: a SCRIPTORIUM_ spelling is named as set, an unset row is default with no spelling",
    after.readRowOrigin("features.tasks").source === "process" && after.readRowOrigin("features.tasks").spelling === "SCRIPTORIUM_TASKS"
      && after.readRowOrigin("integrations.wechat.enabled").spelling === null
      && ["default", "none"].includes(after.readRowOrigin("integrations.wechat.enabled").source),
    JSON.stringify([after.readRowOrigin("features.tasks"), after.readRowOrigin("integrations.wechat.enabled")]));
  let originCredentialThrows = false;
  try {
    after.readRowOrigin(credential.key);
  } catch {
    originCredentialThrows = true;
  }
  check("readRowOrigin refuses a credential row", originCredentialThrows, credential.key);
  const fresh = await import("../config/env.js?probe=2");
  check("a second module instance starts uninstalled (each import is independent)", fresh.isResolvedInstalled() === false);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const envText = fs.readFileSync(path.join(ROOT, "config", "env.js"), "utf8");
  const imports = [...envText.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  check("config/env.js imports only its pure siblings (no node: module, no file load)",
    same(imports.sort(), ["./load.js", "./schema.js"]) && !/readFileSync|readdirSync|statSync/.test(envText), imports.join(" "));
  for (const rel of ["config/schema.js", "config/load.js"]) {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/^\s*\/\/.*$/gm, "");
    check(`${rel} is import-free and reads no environment`, !/^\s*import\s/m.test(code) && !/\bprocess\.env\b/.test(code));
  }
}

// --- (j) drift: a name a server module reads with no row fails --------------------
// The modules are probe-env-example's (source-globs.mjs, phase 4 increment 4.1).
{
  const covered = new Set();
  for (const row of SCHEMA) {
    if (row.removed) continue;
    for (const name of rowSpellings(row)) covered.add(name);
    if (row.exportAs) covered.add(row.exportAs);
  }
  const removedNames = new Set(SCHEMA.filter((row) => row.removed).flatMap(rowSpellings));
  const texts = envScannedFiles({ cwd: ROOT }).map((f) => fs.readFileSync(path.join(ROOT, f), "utf8"));
  const read = new Set();
  for (const text of texts) for (const name of namesFromSourceText(text)) read.add(name);
  const missing = [...read].filter((n) => !covered.has(n) && !removedNames.has(n)).sort();
  const stillRead = [...read].filter((n) => removedNames.has(n)).sort();
  if (stillRead.length) console.log(`  ⚠️  removed rows still read in server modules: ${stillRead.join(", ")}`);
  check(`drift report ran over ${read.size} names read in server modules`, read.size > 0);
  check("every env name a server module reads has a schema row (add the row in the same commit)", missing.length === 0,
    missing.join(", "));
}

// --- (k) 2.3b migration evidence: config.js exports against the old expressions ----
// Each export config.js had before 2.3b, with the expression that computed it
// then: `process.env` (folded and file-filled) is the `env` argument, which
// 2.12 rebuilds as scripts/fixtures/legacy-process-env.mjs (process.env no
// longer holds it), and `x.rawEnv()` is the old, folded rawEnv(); the
// module's other bindings are `c.<NAME>` (each checked in its own row) and a
// private one is inlined. Five arms import config.js in a child and compare
// every row: unset, the plist's REPORT_VIEWER_ spelling, an env file's canonical
// spelling, every name set to "", and the edges (an empty list, an empty binary
// override over an env file). 2.4a deleted ENV_FILE_KEYS, APP_SECRET_ENV_KEYS
// and childProcessEnv and moved scrubNpmPath to config/child-env.js: the fill
// ENV_FILE_KEYS recorded (x.envFileKeys) was a fact of process.env until 2.12
// deleted the fill (each arm now checks process.env gains none of it), the
// credential names are CREDENTIAL_NAMES above, and the old expressions that
// used them use what replaced them.
const OLD_EXPRESSIONS = {
  ROOT_DIR: (env, c, x) => x.rootDir,
  // New in phase 4 increment 4.1 (ROOT_DIR is now its alias): the old ROOT_DIR.
  REPO_ROOT: (env, c, x) => x.rootDir,
  // 2.6b dropped SLACK_ENV_FILE (Connect writes the state dir's secrets.json);
  // 2.11 swapped ALLOW_LIVE_SLACK for DEV_ALLOW_UPSTREAM and added TEST_ASSUME_CLONE.
  ENV_ALIAS_ISOLATION_KEYS: () => ["STATE_DIR", "DEV_ALLOW_UPSTREAM", "LEAK_SWEEP", "WHATSAPP", "MODE", "WORKTREES_ROOT",
    "BIN_DIR_OVERRIDE", "ENV_FILES", "TEST_ASSUME_CLONE"],
  ENV_FILES: (env, c, x) => (env.REPORT_VIEWER_ENV_FILES
    ? env.REPORT_VIEWER_ENV_FILES.split(x.path.delimiter).filter(Boolean)
    : [x.path.join(c.ROOT_DIR, ".env.local"), x.path.join(c.ROOT_DIR, ".env")]),
  // readEnv("MODE") before dropInstanceEnvKeys removed it from process.env; the
  // service label (phase 1 increment 1.5) as the shell set it, else an env file;
  // DEFAULT_PROJECT_DIR (1.6) from the loader's first pass: the process, else a file.
  INSTANCE_ENV: (env, c, x) => {
    const filled = { ...x.rawEnv() };
    c.loadLocalEnvFiles(c.ENV_FILES, filled, x.quiet);
    return {
      MODE: x.rawEnv().REPORT_VIEWER_MODE, SERVICE_LABEL: filled.REPORT_VIEWER_SERVICE_LABEL,
      DEFAULT_PROJECT_DIR: x.firstPass(c).REPORT_VIEWER_DEFAULT_PROJECT_DIR,
    };
  },
  // New in phase 1 increment 1.5: that label when launchd can carry it, else the default.
  DEFAULT_SERVICE_LABEL: () => "local.scriptorium",
  SERVICE_LABEL: (env, c) => {
    const value = String(c.INSTANCE_ENV.SERVICE_LABEL ?? "").trim();
    return /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(value) ? value : "local.scriptorium";
  },
  PORT: (env) => Number(env.PORT || 3777),
  // New in phase 1 increment 1.6 (the hard-coded default it replaces is gone).
  DEFAULT_PROJECT_DIR_SET: (env, c) => Boolean(c.INSTANCE_ENV.DEFAULT_PROJECT_DIR),
  DEFAULT_PROJECT_DIR: (env, c, x) => (c.DEFAULT_PROJECT_DIR_SET
    ? x.path.resolve(c.INSTANCE_ENV.DEFAULT_PROJECT_DIR)
    : x.os.homedir()),
  DEFAULT_STATE_DIR: (env, c, x) => x.defaultState(env, c).dir,
  STATE_DIR: (env, c, x) => x.path.resolve(env.REPORT_VIEWER_STATE_DIR || c.DEFAULT_STATE_DIR),
  STATE_DIR_REASON: (env, c, x) => (env.REPORT_VIEWER_STATE_DIR ? "env" : x.defaultState(env, c).reason),
  IS_DEFAULT_STATE_DIR: (env, c) => c.STATE_DIR === c.DEFAULT_STATE_DIR,
  DEFAULT_LOCK_WAIT_MS: () => 15000,
  LOCK_WAIT_MS: (env, c) => c.parseLockWaitMs(env.REPORT_VIEWER_LOCK_WAIT_MS),
  INSTANCE_MODES: () => ["primary", "dev", "probe"],
  INSTANCE_MODE: (env, c, x) => x.instance(c).mode,
  INSTANCE_MODE_SOURCE: (env, c, x) => x.instance(c).source,
  INSTANCE_MODE_REASON: (env, c, x) => x.instance(c).reason,
  IS_PRIMARY_INSTANCE: (env, c) => c.INSTANCE_MODE === "primary",
  // 2.11 deleted IS_LIVE_SLACK_INSTANCE and LIVE_SLACK_ALLOWED; new: a dev
  // instance's shell opt-in to real upstreams.
  DEV_ALLOW_UPSTREAM: (env) => env.REPORT_VIEWER_DEV_ALLOW_UPSTREAM === "1",
  // New in 1.6: no built-in slug (server.js learns the org's urlKey).
  LINEAR_WORKSPACE: (env) => env.LINEAR_WORKSPACE || "",
  // New in 1.6: replaces a compiled-in suffix strip.
  GITHUB_LOGIN_SUFFIX: (env) => env.REPORT_VIEWER_GITHUB_LOGIN_SUFFIX || "",
  CODEX_DEFAULTS: (env, c) => c.codexDefaults(env),
  WORKSPACES_ROOT: (env, c, x) => x.path.resolve(env.REPORT_VIEWER_WORKSPACES_DIR ||
    c.defaultWorkspacesRoot({ stateDir: c.STATE_DIR, rootDir: c.ROOT_DIR, home: x.os.homedir(), canonical: c.realpathNearestSync })),
  FILE_ROOTS: (env, c, x) => (env.REPORT_VIEWER_FILE_ROOTS
    ? env.REPORT_VIEWER_FILE_ROOTS.split(x.path.delimiter)
    : [x.os.homedir(), ...(c.DEFAULT_PROJECT_DIR_SET && x.fs.existsSync(c.DEFAULT_PROJECT_DIR) ? [c.DEFAULT_PROJECT_DIR] : []),
      c.WORKSPACES_ROOT]).filter(Boolean).map((p) => x.path.resolve(p)),
  REPORTS_ROOT: (env, c) => c.reportsConfig(env).root,
  MARKDOWN_EXTENSIONS: () => new Set([".md", ".markdown"]),
  WORKSPACES_REGISTRY_PATH: (env, c, x) => x.path.join(c.STATE_DIR, "workspaces.json"),
  STATE_BACKUP_DIR: (env, c, x) => x.path.join(c.STATE_DIR, "backups"),
  TERMINAL_REGISTRY_PATH: (env, c, x) => x.path.join(c.STATE_DIR, "terminals.json"),
  TERMINAL_TRANSCRIPT_DIR: (env, c, x) => x.path.join(c.STATE_DIR, "transcripts"),
  // 4.14: DTACH_BIN and PTYHOST_ENABLED are gone; TERMINAL_DTACH_DIR is this, same value.
  LEGACY_DTACH_SOCKET_DIR: (env, c, x) => x.path.join(c.STATE_DIR, "dtach"),
  PTYHOST_DIR: (env, c, x) => x.path.join(c.STATE_DIR, "ptyhost"),
  PTYHOST_SOCK_PATH_MAX_BYTES: () => 103,
  PTYHOST_SOCK_DIR: (env, c) => c.ptyhostSockDir(c.PTYHOST_DIR,
    { uid: typeof process.getuid === "function" ? process.getuid() : 0, stateDir: c.STATE_DIR }),
  PTYHOST_BIN: (env, c, x) => x.path.join(c.ROOT_DIR, "ptyhost.js"),
  // New in 2.4a: transcript-lib.js's own read until then (it reads no env now).
  // 5.13: unset, 10 MiB, or 30 MiB as before under the legacy budget preset.
  TRANSCRIPT_TAIL_BYTES: (env, c) => Math.max(1 << 20, Number(env.REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES) ||
    (c.BUDGETS.preset === "legacy" ? 30 : 10) * 1024 * 1024),
  // New in 2.4a: what each ptyhost daemon read from its env until then (now argv).
  PTYHOST_TEST_LEGACY_INPUT_WRITER: (env) => env.REPORT_VIEWER_PTYHOST_TEST_LEGACY_INPUT_WRITER === "1",
  PTYHOST_BUFFER_BYTES: (env) => Number(env.REPORT_VIEWER_PTYHOST_BUFFER_BYTES) || 8 * 1024 * 1024,
  PTYHOST_HANDSHAKE_IDLE_MS: (env) => Math.max(50, Number(env.REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS) || 5000),
  PTYHOST_PENDING_INPUT_BYTES: (env) => Math.max(64 * 1024, Number(env.REPORT_VIEWER_PTYHOST_PENDING_INPUT_BYTES) || 1024 * 1024),
  PTYHOST_RESTORE_ATTACH_CONCURRENCY: (env) =>
    Math.max(1, Math.min(16, Number(env.REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY) || 4)),
  MIRROR_LAZY_SEED: (env) => env.REPORT_VIEWER_LAZY_SEED !== "0",
  MIRROR_SEED_CONCURRENCY: (env) => (env.REPORT_VIEWER_MIRROR_SEED_CONCURRENCY === "0"
    ? 0
    : Math.max(1, Math.min(16, Number(env.REPORT_VIEWER_MIRROR_SEED_CONCURRENCY) || 2))),
  MIRROR_READ_WAIT_MS: (env, c) => Math.max(5000, c.PTYHOST_HANDSHAKE_IDLE_MS * 3),
  MIRROR_DEMAND_HOLD_MS: (env, c) => c.mirrorDemandHoldMs(env.REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS),
  MIRROR_DEMAND_BOOT_HOLD_MS: (env, c) => Math.min(1500, c.MIRROR_DEMAND_HOLD_MS),
  MIRROR_TEST_SEED_THROW_ID: (env) => env.REPORT_VIEWER_TEST_SEED_THROW_ID || "",
  SPLICE_TEST_HOLD_ID: (env) => env.REPORT_VIEWER_TEST_SPLICE_HOLD_ID || "",
  SPLICE_TEST_HOLD_MS: (env) => Math.max(0, Number(env.REPORT_VIEWER_TEST_SPLICE_HOLD_MS) || 0),
  NOTIF_ENABLED: (env) => env.REPORT_VIEWER_NOTIF !== "0",
  NOTIF_TEST: (env) => env.REPORT_VIEWER_NOTIF_TEST === "1",
  NOTIF_CONFIG_PATH: (env, c, x) => x.path.join(c.STATE_DIR, "notifications-config.json"),
  LEAK_SWEEP_ENV: (env) => env.REPORT_VIEWER_LEAK_SWEEP || "",
  LEAK_SWEEP_DEFAULT: (env, c) => c.leakSweepDefault({
    mode: c.INSTANCE_MODE, source: c.INSTANCE_MODE_SOURCE, isDefaultStateDir: c.IS_DEFAULT_STATE_DIR,
  }),
  LEAK_KILL_ENABLED: (env, c) => c.leakKillEnabled(env),
  SLEEP_INHIBITOR_MODE: (env, c) => c.sleepInhibitorMode(env, c.IS_PRIMARY_INSTANCE),
  // TICKET_WORKTREES_ENABLED left config.js in 3.12 (the ticket-worktrees
  // plugin's enable alias).
  AGENT_STOP_CLASSIFIER: (env, c) => c.agentStopClassifier(env),
  AGENT_RESUME_ASSUME_YOLO: (env, c) => c.agentResumeAssumeYolo(env),
  REVIEWS_CODEX_BYPASS: (env, c) => c.reviewsCodexBypass(env),
  WORKTREES_ROOT: (env, c, x) => env.REPORT_VIEWER_WORKTREES_ROOT ||
    x.path.join(x.path.dirname(c.ROOT_DIR), `${x.path.basename(c.ROOT_DIR)}-worktrees`),
  VIEWER_BIN_DIR: (env, c, x) => env.REPORT_VIEWER_BIN_DIR_OVERRIDE || x.path.join(c.ROOT_DIR, ".viewer-bin"),
  VIEWER_ZDOTDIR: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "zdotdir"),
  VIEWER_CODEX_WRAPPER: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "codex"),
  VIEWER_AGENT_SIGNAL: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "agent-signal"),
  VIEWER_AGENT_STOP: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "agent-stop"),
  VIEWER_CLAUDE_STOP_FENCE: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "claude-stop-fence.cjs"),
  VIEWER_CLAUDE_NOTIFICATION: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "claude-notification"),
  VIEWER_AGENT_SESSION: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "agent-session"),
  VIEWER_CODEX_STOP: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "codex-stop"),
  VIEWER_SIGNAL_POST: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "rv-signal-post"),
  VIEWER_CLAUDE_SETTINGS: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "claude-hooks.json"),
  SIGNAL_SPOOL_DIR: (env, c, x) => x.path.join(c.STATE_DIR, "signal-spool"),
  // New in 2.13 (api-token.js): what a plain env read would give (2.14: unset
  // is enforce outside probe mode).
  API_AUTH: (env, c) => ({
    mode: env.REPORT_VIEWER_API_AUTH || (c.INSTANCE_MODE === "probe" ? "off" : "enforce"),
    requested: env.REPORT_VIEWER_API_AUTH || null,
    warning: null,
  }),
  API_TOKEN_HEADER_PATH: (env, c, x) => x.path.join(c.STATE_DIR, "api-token.header"),
  // New in 0.15: the app CSP enforces; only the report-only escape hatch flips it.
  APP_CSP_REPORT_ONLY: (env) => env.REPORT_VIEWER_CSP === "report-only",
  // Compared by its static pass (every tool, app and facility it located). The
  // refine pass's shell env was childProcessEnv(env) until 2.4a, childEnv's
  // tool purpose since.
  CAPS: (env, c, x) => x.createCapabilities({
    env, platform: process.platform, liveInstance: c.IS_PRIMARY_INSTANCE, pathValue: x.serverPath(env, c),
    shellEnv: x.childEnv({}, { purpose: "tool" }),
  }),
  AGENT_BIN_ENV_KEYS: (env, c, x) => x.AGENT_BIN_ENV_KEYS,
  AGENT_BINARIES: (env, c) => ({
    claude: c.CAPS.tool("claude").path, codex: c.CAPS.tool("codex").path, cursor: c.CAPS.tool("cursor-agent").path,
  }),
  REAL_CODEX_PATH: (env, c) => c.AGENT_BINARIES.codex,
  REAL_CLAUDE_PATH: (env, c) => c.AGENT_BINARIES.claude,
  REAL_AGENT_PATH: (env, c) => c.AGENT_BINARIES.cursor,
  // CLAUDE_CSWAP_PATH, CLAUDE_ACCOUNTS_ENABLED and CLAUDE_ACCOUNTS_PATH left
  // config.js in 3.18 (the cswap-accounts plugin's manifest guard and statePath).
  CLAUDE_SESSION_RUNNER: (env, c, x) => x.path.join(c.ROOT_DIR, "claude-session-runner.js"),
  CLAUDE_SESSION_HOOK: (env, c, x) => x.path.join(c.ROOT_DIR, "claude-session-hook.js"),
  VIEWER_AGENT_WRAPPER: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "agent"),
  VIEWER_CURSOR_AGENT_WRAPPER: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "cursor-agent"),
  VIEWER_CURSOR_STOP: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "rv-cursor-stop"),
  VIEWER_CURSOR_SUBMIT: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "rv-cursor-submit"),
  VIEWER_CURSOR_PLUGIN_DIR: (env, c, x) => x.path.join(c.VIEWER_BIN_DIR, "cursor-plugin"),
  TERMINAL_PATH: (env, c, x) => [
    c.VIEWER_BIN_DIR, ...c.agentSearchDirs(env, c.IS_PRIMARY_INSTANCE).terminalPrefix, x.serverPath(env, c),
  ].filter(Boolean).join(x.path.delimiter),
  // 1.7: a fixed en_US.UTF-8 until then. Now the row when set non-blank, else
  // the launched LC_ALL, then LANG, the first ending in UTF-8 (an env file's
  // LANG never counts), else en_US.UTF-8.
  DEFAULT_TERMINAL_LOCALE: () => "en_US.UTF-8",
  TERMINAL_LOCALE: (env, c, x) => {
    const set = String(env.REPORT_VIEWER_TERMINAL_LOCALE ?? "").trim();
    if (set) return set;
    const launched = x.rawEnv();
    return [launched.LC_ALL, launched.LANG].map((v) => String(v ?? "").trim()).find((v) => /utf-?8$/i.test(v)) ?? "en_US.UTF-8";
  },
  // New in 1.7: WAKE's day start hour, a whole number clamped to 0..23; unset 0.
  DAY_START_HOUR: (env) => (/^\d+$/.test(String(env.REPORT_VIEWER_DAY_START_HOUR ?? "").trim())
    ? Math.min(23, Number(String(env.REPORT_VIEWER_DAY_START_HOUR).trim()))
    : 0),
  // Moved from server.js in 2.9a (integrationConfigured reads GCAL_SCOPE): its
  // old local consts.
  GMAIL_SCOPE: () => "https://www.googleapis.com/auth/gmail.modify",
  GCAL_SCOPE: () => "https://www.googleapis.com/auth/calendar.readonly",
};
// The leaves where two JSON values differ, as `path: old <a> new <b>`.
function leafDiff(at, a, b) {
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) => leafDiff(`${at}.${key}`, a[key], b[key]));
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [`${at}: old ${JSON.stringify(a)} new ${JSON.stringify(b)}`];
}
// The private bindings the old expressions shared, as the child's `x`.
const OLD_HELPERS = `{
  defaultState: (env, c) => c.resolveDefaultStateDir({
    rootDir: c.ROOT_DIR, platform: process.platform, home: os.homedir(), env,
    readdir: (dir) => fs.readdirSync(dir), isFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
  }),
  // 2.11: the mode follows the checkout (a linked worktree's .git is a file).
  instance: (c) => c.resolveInstanceMode({
    modeEnv: c.INSTANCE_ENV.MODE, rootDir: c.ROOT_DIR, fromEnvFile: x.envFileKeys(c).includes("REPORT_VIEWER_MODE"),
    gitIsFile: rawEnv().REPORT_VIEWER_TEST_ASSUME_CLONE === "1" ? () => false
      : (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
  }),
  // ENV_FILE_KEYS (exported until 2.4a): what loadLocalEnvFiles filled into the
  // env as the import found it (rawEnv: folded, no file yet), minus an instance
  // key (phase 1 increment 1.5: a file's SERVICE_LABEL lives in INSTANCE_ENV
  // only, never in process.env).
  envFileKeys: (c) => [...c.loadLocalEnvFiles(c.ENV_FILES, { ...rawEnv() }, { warn() {} })]
    .filter((key) => !Object.keys(c.INSTANCE_ENV).some((name) => key === "REPORT_VIEWER_" + name)),
  // scrubNpmPath moved to config/child-env.js in 2.4a.
  serverPath: (env, c) => scrubNpmPath(env.PATH || "", { npmLifecycle: Boolean(env.npm_lifecycle_event) }),
  // The launch env (folded) with the env files filled under it: process > file.
  firstPass: (c) => {
    const env = { ...rawEnv() };
    c.loadLocalEnvFiles(c.ENV_FILES, env, { warn() {} });
    return env;
  },
}`;
{
  const tmp = tmpDir("config-migrate");
  try {
    const at = (...parts) => path.join(tmp, ...parts);
    const tools = at("tools");
    fs.mkdirSync(tools);
    for (const name of ["claude", "codex", "agent", "gh", "cswap", "terminal-notifier"]) {
      fs.writeFileSync(path.join(tools, name), "#!/bin/sh\n", { mode: 0o755 });
    }
    const emptyFile = at("empty.env");
    fs.writeFileSync(emptyFile, "");
    // One non-default value per row config.js reads (and capabilities.js, for
    // the tool overrides), valid under the old and the new grammar.
    const FIXTURE = {
      "server.port": "4123", "server.apiAuth": "off", "instance.devAllowUpstream": "1", "instance.binDir": at("viewer-bin"),
      "instance.lockWaitMs": "20000", "instance.stateDir": at("state"),
      "instance.serviceLabel": "local.scriptorium-probe.migrate",
      "paths.fileRoots": [at("roots-a"), at("roots-b")].join(path.delimiter), "paths.defaultProjectDir": at("project"),
      "paths.reportsDir": at("reports"), "paths.workspacesDir": at("workspaces"), "paths.worktreesRoot": at("worktrees"),
      "ptyhost.bufferBytes": "4194304",
      "ptyhost.handshakeIdleMs": "7000", "ptyhost.pendingInputBytes": "2097152", "ptyhost.restoreConcurrency": "8",
      "mirror.demandHoldMs": "7000", "mirror.lazySeed": "0", "mirror.seedConcurrency": "3",
      "agents.codexEffort": "high", "agents.codexLegacyOverrides": "1", "agents.codexModel": "fx-model",
      "agents.resumeAssumeYolo": "1", "agents.reviewsCodexBypass": "1", "agents.stopClassifier": "off",
      "agents.searchDirs": [at("agents-a"), tools].join(path.delimiter),
      "agents.claudePath": path.join(tools, "claude"), "agents.codexPath": path.join(tools, "codex"),
      "agents.agentPath": path.join(tools, "agent"),
      "integrations.claudeAccounts.cswapPath": path.join(tools, "cswap"), "integrations.claudeAccounts.enabled": "1",
      "integrations.claudeUsage.enabled": "1", "integrations.claudeUsage.url": "http://127.0.0.1:9/usage",
      "integrations.codexLiveUsage.enabled": "1", "integrations.cursorUsage.enabled": "1",
      "integrations.cursorUsage.fixture": at("cursor-usage.json"),
      "integrations.linearDesktopOpen.enabled": "1", "integrations.linearDesktopOpen.log": at("linear-open.log"),
      "integrations.notionDesktopOpen.enabled": "1", "integrations.notionDesktopOpen.log": at("notion-open.log"),
      "integrations.prReviews.enabled": "1", "integrations.prReviews.ghPath": path.join(tools, "gh"),
      "integrations.reportWatch.enabled": "0", "integrations.requests.enabled": "1",
      "integrations.slackDesktopOpen.enabled": "1", "integrations.slackDesktopOpen.logPath": at("slack-open.log"),
      "integrations.ticketWorktrees.enabled": "1", "integrations.wechat.enabled": "1",
      "integrations.wechat.fixturePath": at("wechat.json"), "integrations.wechat.openLogPath": at("wechat-open.log"),
      "integrations.whatsapp.enabled": "1", "integrations.whatsapp.dbPath": at("ChatStorage.sqlite"),
      "integrations.whatsapp.prefsPath": at("whatsapp.plist"),
      "integrations.windowDescriptions.enabled": "1", "integrations.windowDescriptions.claudePath": path.join(tools, "claude"),
      "integrations.windowDescriptions.codexPath": path.join(tools, "codex"),
      "integrations.windowDescriptions.debounceMs": "6000",
      "host.leakKill": "1", "host.leakSweep": "1", "host.sleepInhibitor": "display",
      "notifications.enabled": "0", "notifications.test": "1", "notifications.os.bin": path.join(tools, "terminal-notifier"),
      "reviews.testHibernateMs": "300", "reviews.githubLoginSuffix": "-acme", "linear.workspace": "acme",
      "test.seedThrowId": "fx-seed", "test.spliceHoldId": "fx-splice",
      "test.spliceHoldMs": "25", "os.xdgStateHome": at("xdg"),
      "terminal.transcriptTailBytes": "2097152", "ptyhost.testLegacyInputWriter": "1",
      "terminal.locale": "fr_FR.UTF-8", "tasks.dayStartHour": "7",
    };
    const rowOf = new Map(SCHEMA.map((row) => [row.key, row]));
    check("the migration fixture names only schema rows", Object.keys(FIXTURE).every((key) => rowOf.has(key)),
      Object.keys(FIXTURE).filter((key) => !rowOf.has(key)).join(", "));
    const legacy = (row) => row.aliases.find((name) => name.startsWith("REPORT_VIEWER_")) ?? row.env;
    const configUrl = pathToFileURL(path.join(ROOT, "config.js")).href;
    const script = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      `const c = await import(${JSON.stringify(configUrl)});`,
      `const { rawEnv: launchedEnv } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "config/env.js")).href)});`,
      `const { foldAliases, legacyProcessEnv } = await import(${JSON.stringify(LEGACY_ENV_URL)});`,
      // Before 2.12, rawEnv() was the launched env folded: the old expressions read that.
      "const rawEnv = () => foldAliases(launchedEnv());",
      `const { childEnv, scrubNpmPath } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "config/child-env.js")).href)});`,
      `const caps = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "capabilities.js")).href)});`,
      `const x = { fs, os, path, rawEnv, childEnv, rootDir: ${JSON.stringify(ROOT)}, quiet: { warn() {} },`,
      "  createCapabilities: caps.createCapabilities, AGENT_BIN_ENV_KEYS: caps.AGENT_BIN_ENV_KEYS,",
      `  ...${OLD_HELPERS} };`,
      `const OLD = {\n${Object.entries(OLD_EXPRESSIONS).map(([name, fn]) => `${name}: ${fn.toString()},`).join("\n")}\n};`,
      'const view = (name, value) => (name === "CAPS" ? value.static : value instanceof Set ? [...value] : value);',
      "const rows = {};",
      "const legacyEnv = legacyProcessEnv(c);",
      "for (const [name, old] of Object.entries(OLD)) {",
      "  let want;",
      "  try { want = view(name, old(legacyEnv, c, x)); } catch (error) { want = `threw ${error.message}`; }",
      "  rows[name] = [JSON.stringify(want), JSON.stringify(view(name, c[name]))];",
      "}",
      'const exported = Object.keys(c).filter((name) => typeof c[name] !== "function");',
      // 2.12: no name the launched env lacks lands in process.env, where the
      // old fill added the old ENV_FILE_KEYS (each file arm has some).
      "const gained = Object.keys(process.env).filter((name) => !Object.hasOwn(launchedEnv(), name)).sort();",
      "let oldFill;",
      "try { oldFill = x.envFileKeys(c).sort(); } catch (error) { oldFill = `threw ${error.message}`; }",
      "process.stdout.write(JSON.stringify({ rows, exported, fill: { gained, oldFill } }));",
    ].join("\n");
    // A state dir of its own unless the arm names one, as migrationEvidence's
    // children: since 2.9b config.js reads the default state dir's
    // settings.json at load, and in a checkout holding state (the root's
    // .logs, or a fresh clone's per-user dir after a first run) a stored value
    // would decide a row no env line sets. probe-state-dir and probe-config-env
    // pin the default-dir resolution itself.
    const run = (env, code = script) => {
      const files = env.SCRIPTORIUM_ENV_FILES ? {} : { REPORT_VIEWER_ENV_FILES: emptyFile };
      // `in`, not truthiness: the "every row set to \"\"" arm's blank spelling
      // must stay the only one (a second, differing spelling fails the load).
      const named = "SCRIPTORIUM_STATE_DIR" in env || "REPORT_VIEWER_STATE_DIR" in env;
      const state = named ? {} : { SCRIPTORIUM_STATE_DIR: at("state") };
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        encoding: "utf8", env: { HOME: at("home"), PATH: process.env.PATH || "", ...state, ...files, ...env },
      });
      try {
        return JSON.parse(child.stdout);
      } catch {
        return { rows: {}, exported: [], error: (child.stderr || "").slice(0, 400) };
      }
    };
    const fileRow = (row) => row.sources.includes("file");
    const legacyEnv = Object.fromEntries(Object.entries(FIXTURE).map(([key, value]) => [legacy(rowOf.get(key)), value]));
    const canonicalFile = at("canonical.env");
    fs.writeFileSync(canonicalFile, Object.entries(FIXTURE).filter(([key]) => fileRow(rowOf.get(key)))
      .map(([key, value]) => `${rowOf.get(key).env}=${value}\n`).join(""));
    const edgeFile = at("edge.env");
    // REAL_CODEX precedes CODEX_PATH: only the shadow keeps the file's REAL_CODEX out.
    fs.writeFileSync(edgeFile, "REPORT_VIEWER_REAL_CODEX=/fx/file-codex\nREPORT_VIEWER_CODEX_PATH=/fx/other-codex\n");
    const shellOnly = Object.fromEntries(Object.entries(FIXTURE).filter(([key]) => !fileRow(rowOf.get(key)))
      .map(([key, value]) => [rowOf.get(key).env, value]));
    const ARMS = [
      ["unset (a stranger's npm start)", {}],
      ["every row in the process env, REPORT_VIEWER_ spelling (the plist's form), MODE=primary",
        { ...legacyEnv, REPORT_VIEWER_MODE: "primary" }],
      ["every file row in an env file, SCRIPTORIUM_ spelling, the rest in the shell, MODE=dev",
        { ...shellOnly, SCRIPTORIUM_MODE: "dev", SCRIPTORIUM_ENV_FILES: canonicalFile }],
      ["every row set to \"\" in the process env", Object.fromEntries(Object.keys(legacyEnv).map((name) => [name, ""]))],
      ["lists of no items, and an empty REAL_CODEX over an env file that sets it and CODEX_PATH",
        { REPORT_VIEWER_FILE_ROOTS: ":", REPORT_VIEWER_ALLOWED_HOSTS: ",", REPORT_VIEWER_REAL_CODEX: "", SCRIPTORIUM_ENV_FILES: edgeFile }],
    ];
    const tableNames = Object.keys(OLD_EXPRESSIONS);
    for (const [label, env] of ARMS) {
      const got = run(env);
      const differ = Object.entries(got.rows).filter(([, [want, have]]) => want !== have)
        .map(([name, [want, have]]) => leafDiff(name, JSON.parse(want ?? "null"), JSON.parse(have ?? "null")).join(" | "));
      check(`2.3b migration (${label}): every config.js export equals its old expression`,
        !got.error && Object.keys(got.rows).length === tableNames.length && differ.length === 0,
        (got.error || differ.join(" | ")).slice(0, 1200));
      // SECRETS (2.6a's SecretStore) is never serialized here: its view's getters
      // would read credentials. SETTINGS (2.9a's settings store),
      // INTEGRATION_CREDENTIAL_KEYS (its credential names) and BUDGETS (5.13's
      // budget preset) are new too.
      const NEW_EXPORTS = ["CONFIG_DIAGNOSTICS", "ENV_FILES_NAMED", "SECRETS", "SETTINGS", "INTEGRATION_CREDENTIAL_KEYS", "BUDGETS"];
      const untabled = got.exported.filter((name) => !tableNames.includes(name) && !NEW_EXPORTS.includes(name));
      check(`2.3b migration (${label}): the table covers every exported constant (${NEW_EXPORTS.join(", ")} are new)`,
        untabled.length === 0 && tableNames.every((name) => got.exported.includes(name)), untabled.join(", "));
      const fileArm = Boolean(env.SCRIPTORIUM_ENV_FILES);
      check(`2.12 no env-file fill (${label}): process.env gains no name the launched env lacks${fileArm
        ? ", where the old fill added some" : ""}`,
        !got.error && same(got.fill?.gained, []) && Array.isArray(got.fill?.oldFill) && (got.fill.oldFill.length > 0) === fileArm,
        (got.error || `gained ${JSON.stringify(got.fill?.gained)} old fill ${JSON.stringify(got.fill?.oldFill)}`).slice(0, 1200));
    }

    // 2.6a: no credential stays in process.env after config.js loads, whether
    // the shell set it, an env file set it (the fill never puts one back, even
    // on the primary) or both; SECRETS still serves it. Names and sources only:
    // the child never prints a value.
    const credentialNames = [...CREDENTIAL_NAMES];
    const credentialFile = at("credentials.env");
    fs.writeFileSync(credentialFile, credentialNames.map((name) => `${name}=fake-file-${name.toLowerCase()}\n`).join(""));
    const shellCredentials = (value) => Object.fromEntries(credentialNames.map((name) => [name, value(name)]));
    const scrubScript = [
      `const c = await import(${JSON.stringify(configUrl)});`,
      "process.stdout.write(JSON.stringify({",
      `  present: ${JSON.stringify(credentialNames)}.filter((name) => Object.hasOwn(process.env, name)),`,
      "  sources: [...new Set(c.SECRETS.keys.filter((key) => key !== \"google.refreshToken\").map((key) => c.SECRETS.source(key)))],",
      "}));",
    ].join("\n");
    const SCRUB_ARMS = [
      ["the shell and an env file set every spelling (primary)", "process",
        { ...shellCredentials((name) => `fake-shell-${name.toLowerCase()}`), SCRIPTORIUM_MODE: "primary" }],
      ["only an env file sets them (primary: the store reads the file, the fill leaves them out)", "file",
        { SCRIPTORIUM_MODE: "primary" }],
      ["the shell sets every spelling to \"\" over an env file (dev)", "suppressed",
        { ...shellCredentials(() => ""), SCRIPTORIUM_MODE: "dev" }],
    ];
    for (const [label, source, env] of SCRUB_ARMS) {
      const got = run({ ...env, SCRIPTORIUM_STATE_DIR: at("secrets-state"), SCRIPTORIUM_ENV_FILES: credentialFile }, scrubScript);
      check(`2.6a: a child's config.js import leaves none of the 11 credential names in its process.env: ${label}`,
        !got.error && same(got.present, []) && same(got.sources, [source]),
        got.error || `present: ${(got.present || []).join(" ")}; sources: ${(got.sources || []).join(" ")}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// --- (l) 2.4b migration evidence: module reads against the old expressions ---------
// Each site 2.4b moved from process.env to readRow (a rawEnv site reads the same
// object as before). `old` is its pre-2.4b expression over the process.env a
// config.js import left before 2.12: the launched env (folded) and the env-file
// fill, minus an invalid file value (scripts/fixtures/legacy-process-env.mjs
// rebuilds it, as process.env no longer holds it). The new
// expression is cut from the module's source right after `at` (which occurs
// once in the file) and evaluated in the same child with readRow, after `lets`
// (earlier statements of the module it uses) and with `scope` (the bindings
// around the site). `use` runs on both sides: what the module does with the
// value, where that is not the value itself.
const RQ = "plugins/requests/server/index.js";
const WA = "plugins/whatsapp/server/index.js";
const SITES_24B = [
  // The requests plugin's register() (phase 3 increment 3.17; requests.js's
  // module-level reads until then) hands setupRequests these as options.
  { rows: ["requests.maxRuns"], file: RQ, at: "maxRuns: ",
    old: (env) => Math.max(1, Number(env.REPORT_VIEWER_MAX_RUNS) || 7) },
  // Intended (2.4b): 0 means no retries (the row's zeroMeans "value"); it was 2.
  { rows: ["requests.maxMergeRetries"], file: RQ, at: "maxMergeRetries: ",
    old: (env) => (/^-?0+$/.test((env.REPORT_VIEWER_MAX_MERGE_RETRIES ?? "").trim())
      ? 0
      : Math.max(0, Number(env.REPORT_VIEWER_MAX_MERGE_RETRIES) || 2)) },
  { rows: ["requests.reapIntervalMs"], file: RQ, at: "reapIntervalMs: ",
    old: (env) => Math.max(0, Number(env.REPORT_VIEWER_REQUESTS_REAP_MS ?? 3 * 60 * 1000)) },
  // RUN_TIMEOUT_MS inlined.
  { rows: ["requests.reapIdleMs"], file: RQ, at: "reapIdleMs: ",
    old: (env) => (env.REPORT_VIEWER_REQUESTS_REAP_IDLE_MS != null
      ? Math.max(0, Number(env.REPORT_VIEWER_REQUESTS_REAP_IDLE_MS))
      : 25 * 60 * 1000) },
  { rows: ["requests.autocompactPct", "tools.claudeAutocompactPctOverride"], file: RQ,
    at: "autocompactPct: ",
    old: (env) => String(env.REPORT_VIEWER_AUTOCOMPACT_PCT || env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || 80) },
  { rows: ["paths.worktreesRoot"], file: RQ, at: "worktreesRoot: ", scope: { rootDir: "/fx/checkout" },
    old: (env, s) => env.REPORT_VIEWER_WORKTREES_ROOT ||
      path.join(path.dirname(s.rootDir), `${path.basename(s.rootDir)}-worktrees`) },
  // The mayTouchSharedRuns scope (setupRequests's worktreesRootSet).
  { rows: ["paths.worktreesRoot"], file: RQ, at: "worktreesRootSet: ",
    old: (env) => Boolean(env.REPORT_VIEWER_WORKTREES_ROOT) },
  // The probe seam (server.js's 2.5a site until 3.17).
  { rows: ["requests.testSeam"], file: RQ, at: "const testSeam = ",
    old: (env) => env.REPORT_VIEWER_REQUESTS_TEST === "1" },
  { rows: ["test.tasks"], file: "terminal-host.js", at: "const TASKS_TEST = ",
    old: (env) => env.REPORT_VIEWER_TASKS_TEST === "1" },
  { rows: ["test.terminalCreateHoldMs"], file: "terminal-host.js", at: "const CREATE_TEST_HOLD_MS = ",
    old: (env) => Math.max(0, Number(env.REPORT_VIEWER_TEST_CREATE_HOLD_MS) || 0) },
  // userShell(): a plain terminal's shell, and a restored entry's after zsh
  // (`use` stands in for the agentShell() / "/bin/sh" fallback).
  { rows: ["os.shell"], file: "terminal-host.js", at: "function userShell() {\n  const shell = ",
    old: (env) => env.SHELL, use: (v) => v || "(zsh, else /bin/sh)" },
  // ptyhost.testLegacyInputWriter has no site: 2.4a moved it to config.js
  // PTYHOST_TEST_LEGACY_INPUT_WRITER (an argv flag to the daemon; (k) covers it).
  // With the TASKS_TEST gate on (test.tasks has its own site).
  { rows: ["test.agentBootReconcileDelayMs"], file: "terminal-host.js", at: "const testAgentBootReconcileDelayMs = ",
    scope: { TASKS_TEST: true },
    old: (env, s) => (s.TASKS_TEST ? Math.max(0, Number(env.REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS) || 0) : 0) },
  // With both headless-xterm dependencies loaded.
  { rows: ["screen.enabled"], file: "terminal-screen.js", at: "export const SCREEN_STATE_ENABLED = ",
    scope: { Terminal: true, SerializeAddon: true },
    old: (env, s) => env.REPORT_VIEWER_SCREEN_STATE !== "0" && Boolean(s.Terminal && s.SerializeAddon) },
  { rows: ["screen.scrollback"], file: "terminal-screen.js", at: "function screenScrollback() {\n  return ",
    old: (env) => {
      const configured = Number(env.REPORT_VIEWER_SCREEN_SCROLLBACK);
      return Math.max(1000, Number.isFinite(configured) && configured ? Math.floor(configured) : 20_000);
    } },
  { rows: ["agents.psSnapshotTtlMs"], file: "agent-recovery.js", at: "const PS_SNAPSHOT_TTL_MS = ",
    old: (env) => {
      const v = Number(env.REPORT_VIEWER_AGENT_PS_TTL_MS);
      return Number.isFinite(v) && v >= 0 ? v : 500;
    } },
  // A forced id is lowercased; none falls through to LaunchServices (null here).
  { rows: ["notifications.steerBundleId"], file: "browser-steer.js", at: "const forced = ",
    use: (v) => (v ? v.toLowerCase() : null), old: (env) => env.REPORT_VIEWER_STEER_BUNDLE_ID },
  // The two names server.js passes as dryRunEnv.
  ...[["notifications.openDryRun", "REPORT_VIEWER_NOTIF_OPEN_DRYRUN"], ["google.gmail.openDryRun", "REPORT_VIEWER_GMAIL_OPEN_DRYRUN"]]
    .map(([row, name]) => ({
      rows: [row], file: "browser-steer.js", scope: { dryRunEnv: name },
      lets: [["DRY_RUN_ROWS", "const DRY_RUN_ROWS = "], ["dryRunRow", "const dryRunRow = "]],
      at: "const dryRunRow = DRY_RUN_ROWS.get(dryRunEnv);\n    if (",
      old: (env, s) => s.dryRunEnv && env[s.dryRunEnv] === "1",
    })),
  { rows: ["notifications.os.enabled"], file: "notification-os.js", at: "const OS_ENABLED = ",
    old: (env) => env.REPORT_VIEWER_NOTIF_OS !== "0" },
  { rows: ["notifications.os.log"], file: "notification-os.js", at: "const OS_LOG = ",
    old: (env) => env.REPORT_VIEWER_NOTIF_OS_LOG || "" },
  { rows: ["notifications.os.sound"], file: "notification-os.js", at: "const OS_SOUND = ",
    old: (env) => env.REPORT_VIEWER_NOTIF_OS_SOUND ?? "Glass" },
  // A set override is returned; none falls through to Homebrew, then PATH (null here).
  { rows: ["notifications.os.bin"], file: "notification-os.js", at: "const override = ",
    use: (v) => v || null, old: (env) => env.REPORT_VIEWER_NOTIF_OS_BIN },
  // Its callers test only === "fail" and === "degraded".
  { rows: ["notifications.os.force"], file: "notification-os.js", at: "const OS_FORCE = ",
    use: (v) => ({ fail: v === "fail", degraded: v === "degraded" }), old: (env) => env.REPORT_VIEWER_NOTIF_OS_FORCE || "" },
  { rows: ["server.baseUrl", "server.port"], file: "notification-os.js", at: "const BASE_URL = ",
    old: (env) => (env.REPORT_VIEWER_BASE_URL || `http://localhost:${env.PORT || 3777}`).replace(/\/$/, "") },
];
// The expression in `source` right after `at`, and its line, when `at` occurs
// once: up to the first `,` or `;` outside brackets, or an unmatched closing
// bracket. A string or template literal is skipped whole (these sites nest none).
function expressionAfter(source, at) {
  const start = source.indexOf(at);
  if (start < 0 || source.indexOf(at, start + 1) >= 0) return null;
  let depth = 0;
  let i = start + at.length;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\"" || ch === "'" || ch === "`") {
      for (i++; i < source.length && source[i] !== ch; i++) if (source[i] === "\\") i++;
    } else if ("([{".includes(ch)) {
      depth++;
    } else if (")]}".includes(ch)) {
      if (depth === 0) break;
      depth--;
    } else if ((ch === "," || ch === ";") && depth === 0) {
      break;
    }
  }
  return { text: source.slice(start + at.length, i).trim(), line: source.slice(0, start).split("\n").length };
}
// A value each typed row refuses; a string or path row refuses none.
const INVALID_BY_TYPE = { bool: "maybe", int: "abc", ms: "abc", pct: "abc", enum: "bogus", url: "not a url" };
// One increment's migration evidence ((l) 2.4b, (o) 2.5a): each site's new
// expression, cut from its module's source, against its old one in a child
// that imports config.js, over the eight arms. `fixture(at)` gives one value per
// row the sites read (`at` names a path in the temp dir), `oldKeptInvalid` the
// rows whose old expression kept a process value the 2.3b grammar refuses,
// `fallbackSecond` the second name of each two-name fallback, `literalKeys` the
// literal readRow keys in the modules (each must have a site) and `literalLabel`
// that check's wording. Every check label starts with `${tag} migration`.
function migrationEvidence({ tag, tmpKind, sites, fixture, oldKeptInvalid, fallbackSecond, literalKeys, literalLabel }) {
  const tmp = tmpDir(tmpKind);
  try {
    const at = (...parts) => path.join(tmp, ...parts);
    const emptyFile = at("empty.env");
    fs.writeFileSync(emptyFile, "");
    const FIXTURE = fixture(at);
    const OLD_KEPT_INVALID = new Set(oldKeptInvalid);
    const FALLBACK_SECOND = fallbackSecond;
    const rowOf = new Map(SCHEMA.map((row) => [row.key, row]));
    const siteRows = new Set(sites.flatMap((site) => site.rows));
    const badFixture = Object.entries(FIXTURE).filter(([key, value]) => {
      const coerced = rowOf.has(key) ? coerceValue(rowOf.get(key), value) : { invalid: true };
      return coerced.invalid || coerced.clamped || coerced.value === rowOf.get(key).default;
    });
    check(`${tag} migration: the fixture names schema rows, each with a valid, in-range, non-default value`,
      badFixture.length === 0, badFixture.map(([key]) => key).join(", "));
    check(`${tag} migration: the fixture has exactly the rows the sites read`,
      same([...siteRows].sort(), Object.keys(FIXTURE).sort()));
    const invalidOf = (key) => INVALID_BY_TYPE[rowOf.get(key).type];
    check(`${tag} migration: each invalid fixture value is one its row refuses`,
      Object.keys(FIXTURE).every((key) => !invalidOf(key) || coerceValue(rowOf.get(key), invalidOf(key)).invalid));

    // Cut each site's expressions from its module, and require every literal
    // readRow key in those modules to have a site.
    const sources = new Map([...new Set(sites.map((site) => site.file))]
      .map((file) => [file, fs.readFileSync(path.join(ROOT, file), "utf8")]));
    const compiled = sites.map((site) => {
      const source = sources.get(site.file);
      const cut = expressionAfter(source, site.at);
      const lets = (site.lets || []).map(([name, after]) => [name, expressionAfter(source, after)?.text ?? null]);
      return {
        label: `${site.file}:${cut?.line ?? "?"} ${site.rows.join(" + ")}`, expr: cut?.text ?? null, lets,
        scope: site.scope || {},
      };
    });
    const readsRow = (site) => [site.expr, ...site.lets.map(([, text]) => text)].some((text) => /\breadRow\(/.test(text ?? ""));
    const uncut = compiled.filter((site) => !site.expr || !readsRow(site) || site.lets.some(([, text]) => !text));
    check(`${tag} migration: each site's anchor occurs once in its module and cuts a readRow expression (or its lets read one)`,
      uncut.length === 0, uncut.map((site) => site.label).join(" | "));
    // Two rows with one default and one fixture value would compare equal on
    // every arm, so a site must also name each of its rows (a "key" literal:
    // browser-steer.js names its two through a map its lets cut).
    const unnamed = sites.flatMap((site, i) => site.rows
      .filter((key) => ![compiled[i].expr, ...compiled[i].lets.map(([, text]) => text)].some((text) => (text ?? "").includes(`"${key}"`)))
      .map((key) => `${compiled[i].label}: ${key}`));
    check(`${tag} migration: each site's cut expression (or its lets) names every row it declares`,
      unnamed.length === 0, unnamed.join(" | "));
    const unsited = [...new Set(literalKeys(sources))].filter((key) => !siteRows.has(key));
    check(`${tag} migration: ${literalLabel}`, unsited.length === 0, unsited.join(", "));

    const configUrl = pathToFileURL(path.join(ROOT, "config.js")).href;
    const envUrl = pathToFileURL(path.join(ROOT, "config/env.js")).href;
    const script = `import path from "node:path";
const c = await import(${JSON.stringify(configUrl)});
const { readRow, readRowSource } = await import(${JSON.stringify(envUrl)});
const { legacyProcessEnv } = await import(${JSON.stringify(LEGACY_ENV_URL)});
// The old expressions read process.env as config.js left it before 2.12.
const legacyEnv = legacyProcessEnv(c);
const SITES = ${JSON.stringify(compiled)};
const OLD = [\n${sites.map((site) => site.old.toString()).join(",\n")}\n];
const USE = [\n${sites.map((site) => (site.use ?? ((v) => v)).toString()).join(",\n")}\n];
const ser = (v) => (v === undefined ? "undefined" : JSON.stringify(v));
const rows = {};
SITES.forEach((site, i) => {
  const names = Object.keys(site.scope);
  const body = [...site.lets.map(([name, text]) => "const " + name + " = " + text + ";"), "return (" + site.expr + ");"];
  let want;
  let have;
  try { want = ser(USE[i](OLD[i](legacyEnv, site.scope))); } catch (error) { want = "threw " + error.message; }
  try {
    // readRowSource and featureReport's \`refused\` (2.9b's settings reasons):
    // the child has no settings.json (its state dir is pinned below) and the
    // fixtures are valid, so no source reads "settings" and nothing is refused.
    const read = new Function("readRow", "readRowSource", "refused", "path", ...names, body.join("\\n"));
    have = ser(USE[i](read(readRow, readRowSource, new Set(), path, ...names.map((name) => site.scope[name]))));
  } catch (error) { have = "threw " + error.message; }
  rows[site.label] = [want, have];
});
process.stdout.write(JSON.stringify({ rows }));`;
    // The script goes to a file, never into argv (a long node argv element is
    // killed on some hosts).
    const scriptFile = at("sites.mjs");
    fs.writeFileSync(scriptFile, script);
    // A state dir of its own unless the arm names one (2.9b: config.js reads
    // the default state dir's settings.json at load, and in the root checkout
    // that is the live install's).
    const run = (env) => {
      const files = env.SCRIPTORIUM_ENV_FILES ? {} : { REPORT_VIEWER_ENV_FILES: emptyFile };
      const state = env.SCRIPTORIUM_STATE_DIR || env.REPORT_VIEWER_STATE_DIR ? {} : { SCRIPTORIUM_STATE_DIR: at("state") };
      const child = spawnSync(process.execPath, [scriptFile], {
        encoding: "utf8", env: { HOME: at("home"), PATH: process.env.PATH || "", ...state, ...files, ...env },
      });
      try {
        return JSON.parse(child.stdout);
      } catch {
        return { rows: {}, error: (child.stderr || "").slice(0, 400) };
      }
    };
    const legacy = (key) => {
      const row = rowOf.get(key);
      return row.aliases.find((name) => name.startsWith("REPORT_VIEWER_")) ?? row.env;
    };
    const fileRow = (key) => rowOf.get(key).sources.includes("file");
    // `keys` in the process env (their REPORT_VIEWER_ spelling), each set to value(key).
    const inProcess = (keys, value) => Object.fromEntries(keys.map((key) => [legacy(key), value(key)]));
    // An env file setting `keys` (file rows only) in their canonical spelling.
    const envFile = (name, keys, value) => {
      const file = at(name);
      fs.writeFileSync(file, keys.filter(fileRow).map((key) => `${rowOf.get(key).env}=${value(key)}\n`).join(""));
      return file;
    };
    const keys = Object.keys(FIXTURE);
    const fixtureFile = envFile("canonical.env", keys, (key) => FIXTURE[key]);
    const shellOnly = keys.filter((key) => !fileRow(key));
    const takesZero = (key) => !(coerceValue(rowOf.get(key), "0").invalid && OLD_KEPT_INVALID.has(key));
    const withInvalid = keys.filter(invalidOf);
    const ARMS = [
      ["unset", {}],
      ["every row in the process env, REPORT_VIEWER_ spelling", inProcess(keys, (key) => FIXTURE[key])],
      ["every file row in an env file, SCRIPTORIUM_ spelling, PORT in the shell",
        { ...inProcess(shellOnly, (key) => FIXTURE[key]), SCRIPTORIUM_ENV_FILES: fixtureFile }],
      ["every name set to \"\" in the process env, over that env file",
        { ...inProcess(keys, () => ""), SCRIPTORIUM_ENV_FILES: fixtureFile }],
      ["0 in the process env (not for a row that refuses it where the old expression kept it)",
        inProcess(keys.filter(takesZero), () => "0")],
      ["an invalid value in the process env (where the old expression fell back to the default)",
        inProcess(withInvalid.filter((key) => !OLD_KEPT_INVALID.has(key)), invalidOf)],
      ["an invalid value in an env file, SCRIPTORIUM_ spelling",
        { SCRIPTORIUM_ENV_FILES: envFile("invalid.env", withInvalid, invalidOf) }],
      // With no two-name fallback this arm would only repeat "unset".
      ...(FALLBACK_SECOND.length ? [["the second name of each two-name fallback alone, in the process env",
        inProcess(FALLBACK_SECOND, (key) => FIXTURE[key])]] : []),
    ];
    const results = new Map();
    for (const [label, env] of ARMS) {
      const got = run(env);
      results.set(label, got.rows);
      const differ = Object.entries(got.rows).filter(([, [want, have]]) => want !== have)
        .map(([site, [want, have]]) => `${site}: old ${want} new ${have}`);
      check(`${tag} migration (${label}): every converted read equals its old expression`,
        !got.error && Object.keys(got.rows).length === sites.length && differ.length === 0,
        (got.error || differ.join(" | ")).slice(0, 1200));
    }
    // A site whose fixture value changes nothing would compare vacuously.
    const unset = results.get(ARMS[0][0]);
    const set = results.get(ARMS[1][0]);
    const inert = Object.keys(unset).filter((site) => set[site]?.[1] === unset[site][1]);
    check(`${tag} migration: every site's value moves with its fixture (process arm vs unset)`, inert.length === 0,
      inert.join(" | "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
// The rows the 2.4b modules read that came after it (no pre-2.4b expression).
const ROWS_AFTER_24B = new Set([
  "test.dtachProbeDelayMs", "requests.runLogMaxBytes", "requests.runLogDays", "test.ptyhostHelloV", "test.historyCacheTtlMs",
]);
// The literal readRow keys in a module's source.
const readRowKeys = (text) => [...text.matchAll(/\breadRow\("([^"]+)"\)/g)].map((m) => m[1]);
migrationEvidence({
  tag: "2.4b", tmpKind: "config-24b", sites: SITES_24B,
  // One non-default value per row the sites read, valid under the old and the
  // new grammar.
  fixture: (at) => ({
    "requests.maxRuns": "3", "requests.maxMergeRetries": "3", "requests.reapIntervalMs": "60000",
    "requests.reapIdleMs": "800", "requests.autocompactPct": "60", "tools.claudeAutocompactPctOverride": "70",
    "requests.testSeam": "1",
    "paths.worktreesRoot": at("worktrees"), "test.tasks": "1", "test.terminalCreateHoldMs": "400",
    "os.shell": at("fx-shell"), "test.agentBootReconcileDelayMs": "1800",
    "screen.enabled": "0", "screen.scrollback": "5000", "agents.psSnapshotTtlMs": "250",
    "notifications.steerBundleId": "com.Google.Chrome", "notifications.openDryRun": "1",
    "google.gmail.openDryRun": "1", "notifications.os.enabled": "0", "notifications.os.log": at("os-fires.jsonl"),
    "notifications.os.sound": "Ping", "notifications.os.bin": at("terminal-notifier"),
    "notifications.os.force": "degraded", "server.baseUrl": "https://dash.example.invalid/", "server.port": "4123",
  }),
  // The 2.3b grammar's own change ((d), (e)): a process value these rows refuse
  // now resolves to the default with a warning, where the old expression kept it
  // (NaN, or the text as written). The env-file arm still covers them: the old
  // fill kept an invalid file value out of process.env.
  oldKeptInvalid: [
    "requests.reapIntervalMs", "requests.reapIdleMs", "requests.autocompactPct", "server.baseUrl", "server.port",
  ],
  // The second name of each two-name fallback, which a set first name hides.
  fallbackSecond: ["tools.claudeAutocompactPctOverride", "server.port"],
  // A row added after 2.4b has no old expression to compare: 4.13's probe-mode
  // dtach seam (test.dtachProbeDelayMs, terminal-host.js), 5.15's run-log
  // cap and expiry (requests.runLogMaxBytes, requests.runLogDays: requests'
  // register()), 5.12's HELLO-v seam (test.ptyhostHelloV, terminal-host.js) and
  // 5.21's HISTORY cache TTL seam (test.historyCacheTtlMs, terminal-host.js).
  literalKeys: (sources) => [...sources.values()].flatMap(readRowKeys).filter((key) => !ROWS_AFTER_24B.has(key)),
  literalLabel: "every literal readRow key in those modules has a site (rows added later exempt: 4.13's test.dtachProbeDelayMs, 5.15's run-log rows, 5.12's test.ptyhostHelloV, 5.21's test.historyCacheTtlMs)",
});

// --- (o) 2.5a migration evidence: server.js reads against the old expressions -----
// Each server.js read outside the Slack area (2.5b's) that 2.5a moved from
// process.env (or readEnv) to readRow, as in (l): server.js is cut, never
// imported. `old` is its pre-2.5a expression.
// The linear plugin's server (server.js's inline block until 3.11).
const LN = "plugins/linear/server/index.js";
// The google plugin's server (server.js's inline blocks until 3.10).
const GG = "plugins/google/server/index.js";
const SITES_25A = [
  // The store config spread (server.js passes a key only when its row is set).
  // The store's whole config object (both consts and both spreads), against
  // the old spreads over the raw values.
  { rows: ["notifications.degradedGraceMs", "notifications.wakeSettleMs"], file: "server.js",
    at: "// Unset rows (no default) leave the store's own defaults.\n      config: ",
    lets: [["NOTIF_DEGRADED_GRACE_MS", "const NOTIF_DEGRADED_GRACE_MS = "], ["NOTIF_WAKE_SETTLE_MS", "const NOTIF_WAKE_SETTLE_MS = "]],
    old: (env) => ({
      ...(env.REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS != null
        ? { degradedGraceMs: Number(env.REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS) || 0 }
        : {}),
      ...(env.REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS != null
        ? { wakeSettleMs: Number(env.REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS) || 0 }
        : {}),
    }) },
  { rows: ["notifications.onlineCheck"], file: "server.js", at: "const NOTIF_ONLINE_CHECK = ",
    old: (env) => env.REPORT_VIEWER_NOTIF_ONLINE_CHECK !== "0" },
  // createLeakMonitor's options: undefined takes the monitor's default, and the
  // monitor floors the interval where it uses it (Math.max(5000, intervalMs)).
  { rows: ["leak.sweepMs"], file: "server.js", at: "take the monitor's own defaults.\n        intervalMs: ",
    use: (v) => Math.max(5000, v ?? 5 * 60 * 1000),
    old: (env) => Number(env.REPORT_VIEWER_LEAK_SWEEP_MS) || undefined },
  { rows: ["leak.cpuPct"], file: "server.js", at: "cpuThreshold: ",
    old: (env) => Number(env.REPORT_VIEWER_LEAK_CPU_PCT) || undefined },
  { rows: ["leak.minAgeSec"], file: "server.js", at: "minDaemonAgeSec: ",
    old: (env) => Number(env.REPORT_VIEWER_LEAK_MIN_AGE_SEC) || undefined },
  { rows: ["leak.scopeRoot"], file: "server.js", at: "scopeRoot: ",
    old: (env) => env.REPORT_VIEWER_LEAK_SCOPE_ROOT || null },
  { rows: ["leak.killCpuPct"], file: "server.js", at: "killCpuThreshold: ",
    old: (env) => Number(env.REPORT_VIEWER_LEAK_KILL_CPU_PCT) || undefined },
  { rows: ["test.workspaces"], file: "server.js", at: "const WORKSPACES_TEST = ",
    old: (env) => env.REPORT_VIEWER_WORKSPACES_TEST === "1" },
  { rows: ["features.tasks"], file: "server.js", at: "const TASKS_ENABLED = ",
    old: (env) => env.REPORT_VIEWER_TASKS === "1" },
  // The 2.4b handoff: terminal-host.js reads the same row ((l)).
  { rows: ["test.tasks"], file: "server.js", at: "const TASKS_TEST = ",
    old: (env) => env.REPORT_VIEWER_TASKS_TEST === "1" },
  // The crash seams, hoisted from the /signal route and the spool replay (each
  // still gated on TASKS_TEST where it is used).
  { rows: ["test.crashSignalBeforeCommit"], file: "server.js", at: "const TEST_CRASH_SIGNAL_BEFORE_COMMIT = ",
    old: (env) => env.REPORT_VIEWER_TEST_CRASH_SIGNAL_BEFORE_COMMIT === "1" },
  { rows: ["test.crashSignalAfterSemantic"], file: "server.js", at: "const TEST_CRASH_SIGNAL_AFTER_SEMANTIC = ",
    old: (env) => env.REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_SEMANTIC === "1" },
  { rows: ["test.crashSignalAfterCommit"], file: "server.js", at: "const TEST_CRASH_SIGNAL_AFTER_COMMIT = ",
    old: (env) => env.REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_COMMIT === "1" },
  { rows: ["test.crashAfterSpoolTask"], file: "server.js", at: "const TEST_CRASH_AFTER_SPOOL_TASK = ",
    old: (env) => env.REPORT_VIEWER_TEST_CRASH_AFTER_SPOOL_TASK === "1" },
  // With the TASKS_TEST gate on (test.tasks has its own site).
  { rows: ["tasks.wakeNotifyQuietMs"], file: "server.js", at: "const WAKE_NOTIFY_BOOT_QUIET_MS = ",
    scope: { TASKS_TEST: true },
    old: (env, s) => (s.TASKS_TEST && /^\d+$/.test(env.REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS || "")
      ? Number(env.REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS)
      : 30000) },
  { rows: ["terminal.webgl"], file: "server.js", at: "const WEBGL_TERMINALS = ",
    old: (env) => env.REPORT_VIEWER_WEBGL === "1" },
  // The whatsapp plugin's register() (server.js's until phase 3 increment 3.6;
  // ctx.config.value as readRow).
  { rows: ["integrations.whatsapp.appRunning"], file: WA, at: "appRunningOverride: ",
    old: (env) => (env.REPORT_VIEWER_WHATSAPP_APP_RUNNING === "1"
      ? true
      : env.REPORT_VIEWER_WHATSAPP_APP_RUNNING === "0" ? false : null) },
  { rows: ["integrations.whatsapp.openLog"], file: WA, at: "const WHATSAPP_OPEN_LOG = ",
    old: (env) => env.REPORT_VIEWER_WHATSAPP_OPEN_LOG || "" },
  { rows: ["agents.activity.finishFallbackMs"], file: "server.js", at: "const AI_FINISH_FALLBACK_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_AI_FINISH_FALLBACK_MS) || 120_000 },
  { rows: ["agents.activity.historyRecallMs"], file: "server.js", at: "const AI_HISTORY_RECALL_MS = ",
    old: (env) => {
      const value = Number(env.REPORT_VIEWER_AI_HISTORY_RECALL_MS);
      return Number.isFinite(value) && value >= 100 ? value : 1_000;
    } },
  { rows: ["agents.activity.finishNotifyDebounceMs"], file: "server.js", at: "const AGENT_FINISH_NOTIFY_DEBOUNCE_MS = ",
    old: (env) => {
      const v = Number(env.REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS);
      return Number.isFinite(v) && v >= 0 ? v : 8_000;
    } },
  { rows: ["agents.activity.cursorTurnSettleMs"], file: "server.js", at: "const CURSOR_TURN_SETTLE_MS = ",
    old: (env) => {
      const v = Number(env.REPORT_VIEWER_CURSOR_TURN_SETTLE_MS);
      return Number.isFinite(v) && v >= 0 ? v : 60_000;
    } },
  { rows: ["signal.spoolMax"], file: "server.js", at: "const SIGNAL_SPOOL_MAX = ",
    old: (env) => Math.max(1, Number(env.REPORT_VIEWER_SIGNAL_SPOOL_MAX) || 500) },
  { rows: ["signal.pendingGraceMs"], file: "server.js", at: "const SIGNAL_SPOOL_PENDING_GRACE_MS = ",
    old: (env) => Math.max(3000, Number(env.REPORT_VIEWER_SIGNAL_SPOOL_PENDING_GRACE_MS) || 5000) },
  { rows: ["signal.replayMs"], file: "server.js", at: "const SIGNAL_SPOOL_REPLAY_INTERVAL_MS = ",
    old: (env) => Math.max(250, Number(env.REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS) || 2000) },
  { rows: ["screen.sampleMs"], file: "server.js", at: "const SCREEN_SAMPLE_THROTTLE_MS = ",
    old: (env) => Math.max(50, Number(env.REPORT_VIEWER_SCREEN_SAMPLE_MS) || 300) },
  { rows: ["terminal.footerRows"], file: "server.js", at: "const SCREEN_FOOTER_ROWS = ",
    old: (env) => Math.max(4, Number(env.REPORT_VIEWER_FOOTER_ROWS) || 12) },
  // agentForkProviders(value): "0" is no providers, anything else claude + codex.
  { rows: ["agents.fork.enabled"], file: "server.js", at: "const AGENT_FORK_PROVIDERS = agentForkProviders(",
    use: (v) => (v === "0" ? "off" : "claude,codex"), old: (env) => env.REPORT_VIEWER_AGENT_FORK },
  // The trust wall's env view, compared as http-trust.js reads it (allowedHosts'
  // split/trim/lowercase, baseUrlParts' http(s) host and origin).
  { rows: ["server.allowedHosts", "server.baseUrl"], file: "server.js",
    at: "const trustWall = createTrustWall({\n  port: PORT,\n  env: ",
    old: (env) => ({ REPORT_VIEWER_ALLOWED_HOSTS: env.REPORT_VIEWER_ALLOWED_HOSTS, REPORT_VIEWER_BASE_URL: env.REPORT_VIEWER_BASE_URL }),
    use: (v) => {
      const hosts = String(v.REPORT_VIEWER_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
      let base = null;
      try {
        const url = new URL(v.REPORT_VIEWER_BASE_URL);
        if (url.protocol === "http:" || url.protocol === "https:") base = [url.host.toLowerCase(), url.origin.toLowerCase()];
      } catch {}
      return { hosts, base };
    } },
  // featureReport's claudeAccounts wall, on an isolated boot (`live` false).
  { rows: ["integrations.claudeAccounts.cswapPath"], file: "server.js", at: "const claudeAccountsWall = ",
    scope: { live: false },
    old: (env, s) => (!s.live && !env.REPORT_VIEWER_CSWAP_PATH ? "no-fixture" : "missing") },
  // 2.9b added a "settings" reason (featureReport's fromSettings): the env-only
  // evidence holds (no settings.json here, so never "settings").
  { rows: ["paths.workspacesDir"], file: "server.js", at: "[\"workspacesRoot\", WORKSPACES_ROOT, ",
    lets: [["fromSettings", "const fromSettings = "]],
    old: (env) => (env.REPORT_VIEWER_WORKSPACES_DIR ? "env" : "default") },
  { rows: ["paths.reportsDir"], file: "server.js", at: "[\"reportsRoot\", REPORTS_ROOT, ",
    lets: [["fromSettings", "const fromSettings = "]],
    old: (env) => (env.REPORTS_DIR ? "env" : "default") },
  // The usage plugin's reads (server.js's until 3.9; ctx.config.value as readRow).
  // No default on the row: the public URL stays in usage.js.
  { rows: ["integrations.claudeUsage.url"], file: "plugins/usage/server/usage.js", at: "const CLAUDE_USAGE_URL = ",
    old: (env) => env.REPORT_VIEWER_CLAUDE_USAGE_URL || "https://api.anthropic.com/api/oauth/usage" },
  { rows: ["usage.codex.rolloutTrustMs"], file: "plugins/usage/server/usage.js", at: "const CODEX_ROLLOUT_TRUST_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_CODEX_ROLLOUT_TRUST_MS) || 10 * 60_000 },
  { rows: ["usage.codex.liveTtlMs"], file: "plugins/usage/server/usage.js", at: "const CODEX_LIVE_TTL_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_CODEX_LIVE_TTL_MS) || 30 * 60_000 },
  { rows: ["usage.costApiBase"], file: "plugins/usage/server/usage.js", at: "const COST_API_BASE = ",
    old: (env) => env.REPORT_VIEWER_COST_API_BASE || "https://api.anthropic.com" },
  { rows: ["linear.notifCacheTtlMs"], file: LN, at: "const LINEAR_NOTIF_CACHE_TTL_MS = ",
    old: (env) => Number(env.LINEAR_NOTIF_CACHE_TTL_MS) || 12_000 },
  { rows: ["linear.planCacheTtlMs"], file: LN, at: "const LINEAR_PLAN_CACHE_TTL_MS = ",
    old: (env) => Number(env.LINEAR_PLAN_CACHE_TTL_MS) || 45_000 },
  { rows: ["linear.planTest"], file: LN, at: "const LINEAR_PLAN_TEST = ",
    old: (env) => env.REPORT_VIEWER_LINEAR_PLAN_TEST === "1" },
  { rows: ["linear.inboxCacheTtlMs"], file: LN, at: "const LINEAR_INBOX_CACHE_TTL_MS = ",
    old: (env) => Number(env.LINEAR_INBOX_CACHE_TTL_MS) || 20_000 },
  { rows: ["linear.inboxTest"], file: LN, at: "const LINEAR_INBOX_TEST = ",
    old: (env) => env.REPORT_VIEWER_LINEAR_INBOX_TEST === "1" },
  { rows: ["google.gmail.notifCacheTtlMs"], file: GG, at: "const GMAIL_NOTIF_CACHE_TTL_MS = ",
    old: (env) => Number(env.GMAIL_NOTIF_CACHE_TTL_MS) || 12_000 },
  { rows: ["google.gmail.notifQuery"], file: GG, at: "const GMAIL_NOTIF_QUERY = ",
    old: (env) => env.GMAIL_NOTIF_QUERY || "in:inbox is:unread" },
  { rows: ["google.gmail.apiBase"], file: GG, at: "const GMAIL_API_BASE = ",
    old: (env) => env.REPORT_VIEWER_GMAIL_API_BASE || "https://gmail.googleapis.com" },
  { rows: ["google.gmail.tokenBase"], file: GG, at: "const GMAIL_TOKEN_BASE = ",
    old: (env) => env.REPORT_VIEWER_GMAIL_TOKEN_BASE || "https://oauth2.googleapis.com" },
  // The platform gate stays outside the cut, so the comparison holds off macOS.
  { rows: ["google.gmail.openNative"], file: GG,
    at: "const GMAIL_OPEN_NATIVE = process.platform === \"darwin\" && ",
    old: (env) => env.REPORT_VIEWER_GMAIL_OPEN_NATIVE !== "0" },
  { rows: ["google.gcal.apiBase"], file: GG, at: "const GCAL_API_BASE = ",
    old: (env) => env.REPORT_VIEWER_GCAL_API_BASE || "https://www.googleapis.com" },
  { rows: ["google.gcal.eventsCacheTtlMs"], file: GG, at: "const GCAL_EVENTS_CACHE_TTL_MS = ",
    old: (env) => Number(env.GCAL_EVENTS_CACHE_TTL_MS) || 60_000 },
  { rows: ["test.shutdownHoldMs"], file: "server.js", at: "const SHUTDOWN_TEST_HOLD_MS = ",
    old: (env) => Math.max(0, Number(env.REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS) || 0) },
];
{
  const rowOf = new Map(SCHEMA.map((row) => [row.key, row]));
  // 2.5b's area: a row any of whose names is a SLACK_ name.
  const slackArea = (key) => rowSpellings(rowOf.get(key)).some((name) => /^(?:(?:REPORT_VIEWER|SCRIPTORIUM)_)?SLACK_/.test(name));
  // linear.apiUrl predates 2.5a (2.6b's loopback-only seam, checked in (h));
  // logging.level is new in 4.9 (logging.maxBytes in 4.11), the two process seam flags in 4.10 and 5.14's
  // retention rows (the mode, the three transcript budgets, the hold seam), and
  // 5.20a's browser scrollback and 5.20's mirror eviction rows ((s)), 5.9's FE
  // auto-reload row and asset salt seam ((u)): no pre-2.5a expression.
  const EXEMPT_25A = new Set(["linear.apiUrl", "logging.level", "logging.maxBytes", "test.processSeams", "test.processBootReject",
    "retention.mode", "terminal.transcriptIdleDays", "terminal.transcriptIdleTailBytes", "terminal.transcriptBudgetBytes",
    "test.retentionHoldMs", "terminal.idleHibernateHours", "terminal.softCap", "terminal.hardCap", "test.idleHibernateMs",
    "terminal.browserScrollback", "mirror.idleEvictMin", "mirror.budgetMb", "test.mirrorEvictMs",
    "fe.autoReload", "test.assetSalt"]);
  migrationEvidence({
    tag: "2.5a", tmpKind: "config-25a", sites: SITES_25A,
    fixture: (at) => ({
      "notifications.degradedGraceMs": "45000", "notifications.wakeSettleMs": "6000", "notifications.onlineCheck": "0",
      "leak.sweepMs": "60000", "leak.cpuPct": "85", "leak.minAgeSec": "600", "leak.scopeRoot": at("leak-scope"),
      "leak.killCpuPct": "95", "test.workspaces": "1", "features.tasks": "1", "test.tasks": "1",
      "test.crashSignalBeforeCommit": "1", "test.crashSignalAfterSemantic": "1", "test.crashSignalAfterCommit": "1",
      "test.crashAfterSpoolTask": "1", "tasks.wakeNotifyQuietMs": "2500", "terminal.webgl": "1",
      "integrations.whatsapp.appRunning": "0", "integrations.whatsapp.openLog": at("whatsapp-open.jsonl"),
      "agents.activity.finishFallbackMs": "45000", "agents.activity.historyRecallMs": "250",
      "agents.activity.finishNotifyDebounceMs": "400", "agents.activity.cursorTurnSettleMs": "1500",
      "signal.spoolMax": "5", "signal.pendingGraceMs": "4000", "signal.replayMs": "750", "screen.sampleMs": "120",
      "terminal.footerRows": "8", "agents.fork.enabled": "0",
      "server.allowedHosts": "devbox.example.invalid:4123,lab.example.invalid:4124",
      "server.baseUrl": "https://dash.example.invalid/", "integrations.claudeAccounts.cswapPath": at("fx-cswap"),
      "paths.workspacesDir": at("workspaces"), "paths.reportsDir": at("reports"),
      "integrations.claudeUsage.url": "http://127.0.0.1:9/usage", "usage.codex.rolloutTrustMs": "120000",
      "usage.codex.liveTtlMs": "60000", "usage.costApiBase": "http://127.0.0.1:9",
      "linear.notifCacheTtlMs": "5000", "linear.planCacheTtlMs": "30000", "linear.planTest": "1",
      "linear.inboxCacheTtlMs": "15000", "linear.inboxTest": "1", "google.gmail.notifCacheTtlMs": "8000",
      "google.gmail.notifQuery": "label:fx-alerts is:unread", "google.gmail.apiBase": "http://127.0.0.1:9/fx-gmail",
      "google.gmail.tokenBase": "http://127.0.0.1:9/fx-oauth", "google.gmail.openNative": "0",
      "google.gcal.apiBase": "http://127.0.0.1:9/fx-gcal", "google.gcal.eventsCacheTtlMs": "90000",
      "test.shutdownHoldMs": "1500",
    }),
    // A refused process value the old expression kept: the grace/settle spread
    // (abc was 0, now the store default) and the url seams (the text as written,
    // now the default or the public URL). The env-file arm still covers them.
    oldKeptInvalid: [
      "notifications.degradedGraceMs", "notifications.wakeSettleMs", "integrations.claudeUsage.url", "usage.costApiBase",
      "google.gmail.apiBase", "google.gmail.tokenBase", "google.gcal.apiBase",
    ],
    fallbackSecond: [],
    literalKeys: (sources) => readRowKeys(sources.get("server.js")).filter((key) => !slackArea(key) && !EXEMPT_25A.has(key)),
    literalLabel: "every literal readRow key in server.js outside the Slack area has a site (linear.apiUrl, logging.level, logging.maxBytes, 4.10's seam flags, 5.14's retention, 5.22's hibernation, 5.20a's browser scrollback, 5.20's mirror eviction and 5.9's auto-reload and asset salt rows exempt)",
  });
}

// --- (p) 2.5b migration evidence: the Slack area's reads ---------------------------
// Each Slack-area read (a SLACK_ name; the credentials stay 2.6's) that 2.5b
// moved from process.env to readRow, as in (o): server.js's boot wall, the rest
// in the slack plugin's server (SL; server.js's inline block until 3.20a). The
// upstream guard's Connect sites (2.11; the credential walls before it)
// compare through config/upstream.js's own isLoopbackUrl, cut from its source
// (the boot step reads its rows from that module's table, by key).
const SL = "plugins/slack/server/index.js";
const CONFIG_SOURCE = fs.readFileSync(path.join(ROOT, "config/upstream.js"), "utf8");
const isLoopbackUrl = (() => {
  const start = CONFIG_SOURCE.indexOf("function isLoopbackUrl(value) {");
  let depth = 0;
  let end = CONFIG_SOURCE.indexOf("{", start);
  for (; end < CONFIG_SOURCE.length; end++) {
    if (CONFIG_SOURCE[end] === "{") depth++;
    else if (CONFIG_SOURCE[end] === "}" && --depth === 0) break;
  }
  return start < 0 ? () => "no isLoopbackUrl in config/upstream.js" : new Function(`return (${CONFIG_SOURCE.slice(start, end + 1)});`)();
})();
const SITES_25B = [
  // The upstream guard on the Connect route (the slack plugin's).
  { rows: ["slack.apiBase"], file: SL, use: isLoopbackUrl,
    at: "refuseUpstream(res, \"Slack Connect\", [",
    old: (env) => env.REPORT_VIEWER_SLACK_API_BASE },
  { rows: ["slack.socket.connectionsOpenUrl"], file: SL, use: isLoopbackUrl,
    at: "refuseUpstream(res, \"Slack Socket Mode\", [",
    old: (env) => env.SLACK_CONNECTIONS_OPEN_URL },
  { rows: ["slack.notif.cacheTtlMs"], file: SL, at: "const SLACK_NOTIF_CACHE_TTL_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_CACHE_TTL_MS) || 60_000 },
  { rows: ["slack.notif.serverRefreshMs"], file: SL, at: "const SLACK_NOTIF_SERVER_REFRESH_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_SERVER_REFRESH_MS) || 60_000 },
  { rows: ["slack.notif.fullRefreshMs"], file: SL, at: "const SLACK_NOTIF_FULL_REFRESH_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_FULL_REFRESH_MS) || 5 * 60_000 },
  { rows: ["slack.notif.socketDownRefreshMs"], file: SL, at: "const SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS) || 10_000 },
  { rows: ["slack.notif.recoveryTickMs"], file: SL, at: "const SLACK_NOTIF_RECOVERY_TICK_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_RECOVERY_TICK_MS) || 5_000 },
  { rows: ["slack.notif.retryBaseMs"], file: SL, at: "const SLACK_NOTIF_RETRY_BASE_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_RETRY_BASE_MS) || 2_000 },
  { rows: ["slack.notif.readTimeoutMs"], file: SL, at: "const SLACK_NOTIF_READ_TIMEOUT_MS = ",
    old: (env) => Math.max(100, Number(env.SLACK_NOTIF_READ_TIMEOUT_MS) || 8_000) },
  { rows: ["slack.notif.recoveryEnabled"], file: SL, at: "const SLACK_NOTIF_RECOVERY_ENABLED = ",
    old: (env) => env.REPORT_VIEWER_SLACK_NOTIF_RECOVERY !== "0" },
  { rows: ["slack.apiBase"], file: SL, at: "const SLACK_API_BASE = ",
    old: (env) => env.REPORT_VIEWER_SLACK_API_BASE || "https://slack.com" },
  // Hoisted from the two deferred-sync log sites (each was `=== "1"`).
  { rows: ["slack.debug"], file: SL, at: "const SLACK_DEBUG = ",
    old: (env) => env.REPORT_VIEWER_SLACK_DEBUG === "1" },
  { rows: ["slack.telemetry.slowMs"], file: SL, at: "const SLACK_TELEMETRY_SLOW_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_TELEMETRY_SLOW_MS) || 2_000 },
  { rows: ["slack.telemetry.callWarn"], file: SL, at: "const SLACK_TELEMETRY_CALL_WARN = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_TELEMETRY_CALL_WARN) || 40 },
  { rows: ["slack.telemetry.pacerWarnMs"], file: SL, at: "const SLACK_TELEMETRY_PACER_WARN_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_TELEMETRY_PACER_WARN_MS) || 1_000 },
  { rows: ["slack.pacer.enabled"], file: SL, at: "const slackRatePacerEnabled = ",
    old: (env) => env.REPORT_VIEWER_SLACK_PACER !== "0" },
  // `!= null` read a blank PACER_FAST as set, so fast; the 2.3b grammar reads a
  // blank bool as unset (the base decides), so the old side tests truthiness.
  // Intended (2.5b): the fallback is "the base is not https://slack.com", so a
  // SLACK_API_BASE of https://slack.com itself now paces (no arm sets it).
  { rows: ["slack.pacer.fast", "slack.apiBase"], file: SL, at: "const slackRatePacerFast = ",
    lets: [["SLACK_API_BASE", "const SLACK_API_BASE = "]],
    old: (env) => (env.REPORT_VIEWER_SLACK_PACER_FAST
      ? env.REPORT_VIEWER_SLACK_PACER_FAST !== "0"
      : !!env.REPORT_VIEWER_SLACK_API_BASE) },
  { rows: ["slack.pacer.interactiveTimeoutMs"], file: SL, at: "interactiveTimeoutMs: ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_PACER_INTERACTIVE_TIMEOUT_MS) || 3500 },
  { rows: ["slack.pacer.backgroundTimeoutMs"], file: SL, at: "backgroundTimeoutMs: ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_PACER_BACKGROUND_TIMEOUT_MS) || 12_000 },
  // Spread into the search research's options only when set.
  { rows: ["slack.mcpUrl"], file: SL, at: "const SLACK_MCP_URL = ",
    use: (v) => (v ? { endpoint: v } : {}), old: (env) => env.REPORT_VIEWER_SLACK_MCP_URL },
  { rows: ["slack.notif.revalidateFloorMs"], file: SL, at: "const SLACK_REVALIDATE_FLOOR_MS = ",
    old: (env) => Number(env.SLACK_REVALIDATE_FLOOR_MS) || 15_000 },
  { rows: ["slack.notif.revalidateMs"], file: SL, at: "const SLACK_NOTIF_REVALIDATE_MS = ",
    old: (env) => Number(env.SLACK_NOTIF_REVALIDATE_MS) || 60_000 },
  { rows: ["slack.wake.pollIntervalMs"], file: SL, at: "pollIntervalMs: ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_WAKE_POLL_MS) || 60_000 },
  { rows: ["slack.wake.pollCap"], file: SL, at: "pollCap: ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_WAKE_POLL_CAP) || 2 },
  { rows: ["slack.wake.pollConcurrency"], file: SL, at: "pollConcurrency: ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_WAKE_POLL_CONCURRENCY) || 4 },
  { rows: ["slack.follow.syncDelayMs"], file: SL, at: "const SLACK_FOLLOW_SYNC_DELAY_MS = ",
    old: (env) => Number(env.SLACK_FOLLOW_SYNC_DELAY_MS) || 30_000 },
  { rows: ["slack.socket.connectionsOpenUrl"], file: SL, at: "const SLACK_CONNECTIONS_OPEN_URL = ",
    old: (env) => env.SLACK_CONNECTIONS_OPEN_URL || "https://slack.com/api/apps.connections.open" },
  { rows: ["slack.notif.eventTargetDebounceMs"], file: SL, at: "const SLACK_EVENT_TARGET_DEBOUNCE_MS = ",
    old: (env) => Number(env.SLACK_EVENT_TARGET_DEBOUNCE_MS) || 75 },
  { rows: ["slack.socket.heartbeatMs"], file: SL, at: "const SLACK_SOCKET_HEARTBEAT_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_HEARTBEAT_MS) || 25000 },
  { rows: ["slack.socket.deadMs"], file: SL, at: "const SLACK_SOCKET_DEAD_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_DEAD_MS) || 45000 },
  { rows: ["slack.socket.connectTimeoutMs"], file: SL, at: "const SLACK_SOCKET_CONNECT_TIMEOUT_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS) || 10_000 },
  { rows: ["slack.socket.helloTimeoutMs"], file: SL, at: "const SLACK_SOCKET_HELLO_TIMEOUT_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS) || 8_000 },
  { rows: ["slack.socket.reconnectBaseMs"], file: SL, at: "const SLACK_SOCKET_RECONNECT_BASE_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_RECONNECT_BASE_MS) || 1_000 },
  { rows: ["slack.socket.stableMs"], file: SL, at: "const SLACK_SOCKET_STABLE_MS = ",
    old: (env) => Number(env.REPORT_VIEWER_SLACK_STABLE_MS) || 60_000 },
  // SLACK_EVENTS_SILENT_WINDOW_MS was the fallback (20 min; pinned below).
  { rows: ["slack.eventsSilentMs"], file: SL, at: "const SLACK_EVENTS_SILENT_MS = ",
    old: (env) => {
      const raw = env.REPORT_VIEWER_SLACK_EVENTS_SILENT_MS;
      return raw != null && raw.trim() !== "" && Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : 20 * 60_000;
    } },
];
{
  const rowOf = new Map(SCHEMA.map((row) => [row.key, row]));
  const slackArea = (key) => rowSpellings(rowOf.get(key)).some((name) => /^(?:(?:REPORT_VIEWER|SCRIPTORIUM)_)?SLACK_/.test(name));
  const { SLACK_EVENTS_SILENT_WINDOW_MS } = await import("../plugins/slack/server/slack-event-delivery.js");
  check("2.5b migration: slack.eventsSilentMs's default is slack-event-delivery.js's SLACK_EVENTS_SILENT_WINDOW_MS",
    rowOf.get("slack.eventsSilentMs")?.default === SLACK_EVENTS_SILENT_WINDOW_MS);
  check("2.5b migration: server.js and the slack plugin read no SLACK_ name from process.env (the credentials go through SECRETS)",
    ![fs.readFileSync(path.join(ROOT, "server.js"), "utf8"), fs.readFileSync(path.join(ROOT, SL), "utf8")]
      .some((source) => /process\.env\.(?:(?:REPORT_VIEWER|SCRIPTORIUM)_)?SLACK_/.test(source)));
  migrationEvidence({
    tag: "2.5b", tmpKind: "config-25b", sites: SITES_25B,
    fixture: () => ({
      "slack.apiBase": "http://127.0.0.1:9/fx-slack",
      "slack.socket.connectionsOpenUrl": "http://127.0.0.1:9/fx-slack/api/apps.connections.open",
      "slack.mcpUrl": "http://127.0.0.1:9/fx-mcp", "slack.debug": "1",
      "slack.notif.cacheTtlMs": "30000", "slack.notif.serverRefreshMs": "45000", "slack.notif.fullRefreshMs": "600000",
      "slack.notif.socketDownRefreshMs": "20000", "slack.notif.recoveryTickMs": "7000", "slack.notif.retryBaseMs": "3000",
      "slack.notif.readTimeoutMs": "6000", "slack.notif.recoveryEnabled": "0", "slack.notif.revalidateFloorMs": "20000",
      "slack.notif.revalidateMs": "90000", "slack.notif.eventTargetDebounceMs": "50",
      "slack.telemetry.slowMs": "2500", "slack.telemetry.callWarn": "60", "slack.telemetry.pacerWarnMs": "1500",
      "slack.pacer.enabled": "0", "slack.pacer.fast": "1", "slack.pacer.interactiveTimeoutMs": "5000",
      "slack.pacer.backgroundTimeoutMs": "20000", "slack.wake.pollIntervalMs": "120000", "slack.wake.pollCap": "3",
      "slack.wake.pollConcurrency": "2", "slack.follow.syncDelayMs": "40000", "slack.socket.heartbeatMs": "20000",
      "slack.socket.deadMs": "60000", "slack.socket.connectTimeoutMs": "15000", "slack.socket.helloTimeoutMs": "9000",
      "slack.socket.reconnectBaseMs": "2000", "slack.socket.stableMs": "75000", "slack.eventsSilentMs": "600000",
    }),
    // A refused process value the old expression kept: the url seams (the text
    // as written; an invalid SLACK_API_BASE threw at boot in new URL()) and
    // PACER_FAST ("maybe" was not "0", so fast; now unset). The env-file arm
    // still covers them.
    oldKeptInvalid: ["slack.apiBase", "slack.socket.connectionsOpenUrl", "slack.mcpUrl", "slack.pacer.fast"],
    // slackRatePacerFast's fallback: a set Slack base with PACER_FAST unset.
    fallbackSecond: ["slack.apiBase"],
    literalKeys: (sources) => [...sources.values()].flatMap(readRowKeys).filter(slackArea),
    literalLabel: "every literal readRow key in the Slack area (server.js and the slack plugin) has a site",
  });
}

// --- (m) the 2.3b helpers: parseEnvText, envView, fileDiagnosticsCard -------------
{
  check("parseEnvText: assignments in file order; blank, # and non-assignment lines skipped; quotes and comments as 0.13",
    same(parseEnvText("# note\n\nA_ONE=1\nnot a line\nB_TWO=\"x # y\" # c\r\nA_ONE=2\nC_3=v # c\n export D=1\n"),
      [["A_ONE", "1"], ["B_TWO", "x # y"], ["A_ONE", "2"], ["C_3", "v"]]));

  const resolved = resolveConfig({
    processEnv: {
      REPORT_VIEWER_REAL_CODEX: "/fx/codex", REPORT_VIEWER_LAZY_SEED: "yes", SCRIPTORIUM_AGENT_SEARCH_DIRS: "/fx/a:/fx/b",
      REPORT_VIEWER_GITHUB_LOGIN_SUFFIX: "", SCRIPTORIUM_PTYHOST_BUFFER_BYTES: "1.5", SLACK_API_TOKEN: "",
      // Removed (4.14): never in the view.
      REPORT_VIEWER_PTYHOST: "1", REPORT_VIEWER_DTACH: "",
    },
    fileEnv: { SCRIPTORIUM_MIRROR_DEMAND_HOLD_MS: "0.0" },
    schema: SCHEMA,
  });
  const view = envView(SCHEMA, resolved);
  check("envView: a bool is 1/0, a list joined, a file value parsed (0.0 hold -> 0)",
    view.REPORT_VIEWER_LAZY_SEED === "1" && view.REPORT_VIEWER_AGENT_SEARCH_DIRS === "/fx/a:/fx/b"
      && view.REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS === "0", JSON.stringify(view));
  check("envView: only the spelling that won, under its internal name (capabilities names the override that was set)",
    !("REPORT_VIEWER_CODEX_PATH" in view) && view.REPORT_VIEWER_REAL_CODEX === "/fx/codex"
      && same(resolved.spellings["agents.codexPath"], { name: "REPORT_VIEWER_REAL_CODEX", empty: false }));
  const lists = envView(SCHEMA, resolveConfig({ processEnv: { SCRIPTORIUM_FILE_ROOTS: ":", SCRIPTORIUM_ALLOWED_HOSTS: " , " }, schema: SCHEMA }));
  check("envView: a set list of no items is its bare separator (never \"\", which reads as unset)",
    lists.REPORT_VIEWER_FILE_ROOTS === ":" && lists.REPORT_VIEWER_ALLOWED_HOSTS === ",", JSON.stringify(lists));
  check("envView: a set-but-empty row stays \"\" (as process.env had it); an empty secret is absent",
    view.REPORT_VIEWER_GITHUB_LOGIN_SUFFIX === "" && resolved.spellings["reviews.githubLoginSuffix"]?.empty === true
      && !("SLACK_API_TOKEN" in view));
  check("envView: a refused value carries the default; an unset row is absent; the view is frozen",
    view.REPORT_VIEWER_PTYHOST_BUFFER_BYTES === "8388608" && !("REPORT_VIEWER_NOTIF" in view) && Object.isFrozen(view));
  check("envView: no wire or removed name", SCHEMA.filter((row) => row.wire || row.removed)
    .every((row) => rowSpellings(row).every((name) => !(name in view))));

  const fileCard = fileDiagnosticsCard([
    { level: "warn", code: "invalid", key: "ptyhost.bufferBytes", env: "SCRIPTORIUM_PTYHOST_BUFFER_BYTES", source: "file" },
    { level: "info", code: "deprecated-alias", key: "mirror.lazySeed", env: "REPORT_VIEWER_LAZY_SEED", source: "file" },
    { level: "warn", code: "invalid", key: "notifications.enabled", env: "REPORT_VIEWER_NOTIF", source: "process" },
    { level: "warn", code: "removed", key: "removed.doordash", env: "REPORT_VIEWER_DOORDASH", source: "file", reason: "gone" },
  ]);
  check("fileDiagnosticsCard: the file layer's warnings only (no info, no process line), codes and names",
    fileCard?.title === "2 env file lines are not used as written"
      && fileCard.body.startsWith("invalid SCRIPTORIUM_PTYHOST_BUFFER_BYTES; removed REPORT_VIEWER_DOORDASH (gone). ")
      && !fileCard.body.includes("REPORT_VIEWER_LAZY_SEED") && !fileCard.body.includes("REPORT_VIEWER_NOTIF"), JSON.stringify(fileCard));
  check("fileDiagnosticsCard: one line reads singular; none (or only process lines) is null",
    fileDiagnosticsCard([{ level: "warn", code: "unknown", env: "SCRIPTORIUM_FX", source: "file" }])?.title
      === "An env file line is not used as written"
      && fileDiagnosticsCard([]) === null
      && fileDiagnosticsCard([{ level: "warn", code: "invalid", env: "PORT", source: "process" }]) === null);
}

// --- (n) scripts/config-gen.mjs: --precheck, --child-env-diff, --rename-hints ------
{
  const tmp = tmpDir("config-gen");
  try {
    const SENTINEL = "sentinel-cg-77";
    const gen = (args, env = {}) => {
      const run = spawnSync(process.execPath, [path.join(ROOT, "scripts", "config-gen.mjs"), ...args], {
        encoding: "utf8", env: { HOME: path.join(tmp, "home"), PATH: process.env.PATH || "", ...env },
      });
      const lines = (run.stdout || "").split("\n").filter((line) => line && !line.startsWith("#"));
      const byName = Object.fromEntries(lines.map((line) => line.split(/\s{2,}/)).map(([name, ...rest]) => [name, rest.join(" ")]));
      return { status: run.status, out: `${run.stdout}${run.stderr}`, byName };
    };
    const outputs = [];
    const fxEnv = path.join(tmp, "fx.env");
    fs.writeFileSync(fxEnv, [
      "REPORT_VIEWER_TASKS=1", "SCRIPTORIUM_NOTIF=1", `SCRIPTORIUM_PTYHOST_BUFFER_BYTES=1.5`,
      "REPORT_VIEWER_LAZY_SEED=true", `SCRIPTORIUM_FX_UNKNOWN=${SENTINEL}`, "REPORT_VIEWER_DOORDASH=1",
      `SCRIPTORIUM_STATE_DIR=/fx/${SENTINEL}`, "SCRIPTORIUM_MAX_MERGE_RETRIES=0", "SCRIPTORIUM_SLEEP_INHIBITOR=ac",
      `FX_PLAIN=${SENTINEL}`, "SCRIPTORIUM_FOOTER_ROWS=2", "SCRIPTORIUM_FOOTER_ROWS=9",
      "SCRIPTORIUM_FILE_ROOTS=/fx/a: /fx/b", `SCRIPTORIUM_CODEX_PATH=/fx/${SENTINEL}`, `REPORT_VIEWER_REAL_CODEX=/fx/other-${SENTINEL}`, "",
    ].join("\n"));
    const pre = gen(["--precheck", "--env-file", fxEnv, "--launchd-base"]);
    outputs.push(pre.out);
    const want = {
      REPORT_VIEWER_TASKS: "file features.tasks deprecated-alias",
      SCRIPTORIUM_NOTIF: "file notifications.enabled ok",
      SCRIPTORIUM_PTYHOST_BUFFER_BYTES: "file ptyhost.bufferBytes invalid",
      REPORT_VIEWER_LAZY_SEED: "file mirror.lazySeed changed",
      SCRIPTORIUM_FX_UNKNOWN: "file - unknown",
      REPORT_VIEWER_DOORDASH: "file removed.doordash removed",
      SCRIPTORIUM_STATE_DIR: "file instance.stateDir forbidden",
      SCRIPTORIUM_MAX_MERGE_RETRIES: "file requests.maxMergeRetries changed",
      SCRIPTORIUM_SLEEP_INHIBITOR: "file host.sleepInhibitor changed",
      FX_PLAIN: "file - ok",
      SCRIPTORIUM_FOOTER_ROWS: "file terminal.footerRows changed",
      SCRIPTORIUM_FILE_ROOTS: "file paths.fileRoots changed",
      SCRIPTORIUM_CODEX_PATH: "file agents.codexPath ok",
      REPORT_VIEWER_REAL_CODEX: "file agents.codexPath conflict",
      HOME: "base os.home ok",
      PATH: "base os.path ok",
    };
    const wrong = Object.entries(want).filter(([name, line]) => pre.byName[name] !== line)
      .map(([name, line]) => `${name}: want "${line}" got "${pre.byName[name]}"`);
    check("config-gen --precheck: one line per name, its source, row and class (the first of two lines counts, as at boot)",
      wrong.length === 0 && Object.keys(pre.byName).length === Object.keys(want).length + 4, wrong.join(" | ") || pre.out);
    check("config-gen --precheck exits 1 on invalid/changed/conflict/unknown/forbidden and ends with a summary line",
      pre.status === 1 && /^# 20 names \(mode primary\): /m.test(pre.out), pre.out.slice(-300));
    const conflictEnv = path.join(tmp, "conflict.env");
    fs.writeFileSync(conflictEnv, "SCRIPTORIUM_NOTIF=1\nREPORT_VIEWER_NOTIF=0\n");
    const conflict = gen(["--precheck", "--env-file", conflictEnv, "--launchd-base"]);
    const isolation = gen(["--precheck", "--env-file", conflictEnv], { SCRIPTORIUM_STATE_DIR: "/fx/a", REPORT_VIEWER_STATE_DIR: "/fx/b" });
    check("config-gen --precheck: a second spelling of a row set differently in one layer is conflict (exit 1); the winner keeps its class",
      conflict.status === 1 && conflict.byName.REPORT_VIEWER_NOTIF === "file notifications.enabled conflict"
        && conflict.byName.SCRIPTORIUM_NOTIF === "file notifications.enabled ok", conflict.out);
    const edgeEnv = path.join(tmp, "edge.env");
    fs.writeFileSync(edgeEnv, [
      "REPORT_VIEWER_REAL_CODEX=/fx/file-codex", "REPORT_VIEWER_CODEX_PATH=/fx/file-other",
      "REPORT_VIEWER_REAL_CLAUDE=/fx/file-claude", "SCRIPTORIUM_STATE_DIR=/fx/a", "REPORT_VIEWER_STATE_DIR=\"/fx/a \"",
      "SCRIPTORIUM_GITHUB_LOGIN_SUFFIX=\"  \"", "SCRIPTORIUM_DTACH=/fx/dtach", "SCRIPTORIUM_ALLOWED_HOSTS=a.example:1, b.example:2", "SCRIPTORIUM_BIN_DIR=/fx/bin", "",
    ].join("\n"));
    const edge = gen(["--precheck", "--env-file", edgeEnv],
      { SCRIPTORIUM_REAL_CODEX: "", SCRIPTORIUM_CLAUDE_PATH: "/fx/plist-claude", SCRIPTORIUM_CURSOR_PLUGIN: "" });
    outputs.push(edge.out);
    const wantEdge = {
      REPORT_VIEWER_REAL_CODEX: "file agents.codexPath deprecated-alias", // shadowed by the shell's "": no conflict
      REPORT_VIEWER_CODEX_PATH: "file agents.codexPath deprecated-alias",
      REPORT_VIEWER_REAL_CLAUDE: "file agents.claudePath changed", // the shell sets the row under another name
      SCRIPTORIUM_STATE_DIR: "file instance.stateDir conflict", // raw values differ: the env-file load throws
      REPORT_VIEWER_STATE_DIR: "file instance.stateDir conflict",
      SCRIPTORIUM_GITHUB_LOGIN_SUFFIX: "file reviews.githubLoginSuffix changed", // whitespace only: "" now, "  " before
      SCRIPTORIUM_DTACH: "file removed.dtach removed", // 4.14
      SCRIPTORIUM_ALLOWED_HOSTS: "file server.allowedHosts ok", // http-trust.js trimmed each host already
      SCRIPTORIUM_BIN_DIR: "file - unknown", // a set wire twin
    };
    const wrongEdge = Object.entries(wantEdge).filter(([name, line]) => edge.byName[name] !== line)
      .map(([name, line]) => `${name}: want "${line}" got "${edge.byName[name]}"`);
    check("config-gen --precheck edges: a process-shadowed line is no conflict, a row split across layers is changed, "
      + "an isolation pair differing raw is conflict in a file, whitespace-only is changed, a set wire twin is unknown",
      wrongEdge.length === 0 && !("SCRIPTORIUM_CURSOR_PLUGIN" in edge.byName) && edge.status === 1, wrongEdge.join(" | ") || edge.out);
    check("config-gen --precheck: two differing spellings of an isolation key are both conflict (the boot refuses to start)",
      isolation.status === 1 && isolation.byName.SCRIPTORIUM_STATE_DIR === "env instance.stateDir conflict"
        && isolation.byName.REPORT_VIEWER_STATE_DIR === "env instance.stateDir conflict", isolation.out);
    const cleanEnv = path.join(tmp, "clean.env");
    fs.writeFileSync(cleanEnv, "SCRIPTORIUM_NOTIF=1\nREPORT_VIEWER_TASKS=1\nREPORT_VIEWER_DOORDASH=1\n");
    const clean = gen(["--precheck", "--env-file", cleanEnv], { REPORT_VIEWER_LAZY_SEED: "0", REPORT_VIEWER_PTYHOST: "0", FX_SHELL_ONLY: SENTINEL });
    outputs.push(clean.out);
    check("config-gen --precheck: only ok, deprecated-alias and removed exits 0; the shell's own names are skipped",
      clean.status === 0 && clean.byName.REPORT_VIEWER_LAZY_SEED === "env mirror.lazySeed deprecated-alias"
        && clean.byName.REPORT_VIEWER_PTYHOST === "env removed.ptyhost removed"
        && clean.byName.HOME === "env os.home ok" && !("FX_SHELL_ONLY" in clean.byName), clean.out);

    if (process.platform === "darwin") {
      const plist = path.join(tmp, "fx.plist");
      fs.writeFileSync(path.join(tmp, "fx.json"), JSON.stringify({
        Label: "fx.label",
        EnvironmentVariables: {
          SCRIPTORIUM_DEFAULT_PROJECT_DIR: `/fx/${SENTINEL}`, LINEAR_WORKSPACE: "acme", CODEX_HOME: "/fx/codex",
          LINEAR_API_KEY: SENTINEL, FX_PLAIN: "1",
          REPORT_VIEWER_TASKS: "1", REPORT_VIEWER_SLEEP_INHIBITOR: "display", SCRIPTORIUM_LAZY_SEED: "yes",
          // 2.4a's terminal.passEnv: an app row's name kept, a name only an env
          // file sets, and a credential (skipped even when named).
          CHROME_PATH: `/fx/${SENTINEL}`, SCRIPTORIUM_TERMINAL_PASS_ENV: "CHROME_PATH,FX_FILE_KEPT,LINEAR_API_KEY",
        },
      }));
      spawnSync("plutil", ["-convert", "xml1", "-o", plist, path.join(tmp, "fx.json")]);
      const plistPre = gen(["--precheck", "--env-file", cleanEnv, "--plist", plist]);
      outputs.push(plistPre.out);
      check("config-gen --precheck --plist: plist names are judged as the process layer",
        plistPre.byName.REPORT_VIEWER_SLEEP_INHIBITOR === "plist host.sleepInhibitor deprecated-alias"
          && plistPre.byName.SCRIPTORIUM_LAZY_SEED === "plist mirror.lazySeed changed"
          && plistPre.byName.FX_PLAIN === "plist - ok" && plistPre.byName.LINEAR_API_KEY === "plist linear.apiKey ok",
        plistPre.out);
      const keptEnv = path.join(tmp, "kept.env");
      fs.writeFileSync(keptEnv, `FX_FILE_KEPT=${SENTINEL}\nFX_FILE_DROPPED=${SENTINEL}\n`);
      const diff = gen(["--child-env-diff", "--env-file", fxEnv, "--env-file", keptEnv, "--plist", plist, "--launchd-base"]);
      outputs.push(diff.out);
      const wantDiff = {
        SCRIPTORIUM_DEFAULT_PROJECT_DIR: "plist user no", LINEAR_WORKSPACE: "plist integration no", // app knobs, either spelling
        CODEX_HOME: "plist external yes", LINEAR_API_KEY: "plist integration no", // a credential, though passEnv names it
        FX_PLAIN: "plist - yes", REPORT_VIEWER_TASKS: "plist user no", HOME: "base external yes",
        PATH: "base external yes", REPORT_VIEWER_DOORDASH: "file removed no", SCRIPTORIUM_NOTIF: "file internal no",
        CHROME_PATH: "plist test yes", SCRIPTORIUM_TERMINAL_PASS_ENV: "plist user no", // an app row passEnv keeps
        FX_FILE_KEPT: "file - yes", FX_FILE_DROPPED: "file - no", // an env file's name only when passEnv names it
      };
      const wrongDiff = Object.entries(wantDiff).filter(([name, line]) => diff.byName[name] !== line)
        .map(([name, line]) => `${name}: want "${line}" got "${diff.byName[name]}"`);
      const listed = Object.values(diff.byName);
      const notPassed = listed.filter((line) => line.endsWith(" no")).length;
      check("config-gen --child-env-diff: childEnv's terminal answer per name (externals and unclaimed names pass, app knobs and "
        + "credentials do not, terminal.passEnv keeps a name from the plist or an env file but never a credential; a file line "
        + "the plist shadows is not listed), one summary line, exit 0",
        wrongDiff.length === 0 && !("SCRIPTORIUM_SLEEP_INHIBITOR" in diff.byName) && diff.status === 0
          && /^# NAME {2}source {2}scope {2}passed$/m.test(diff.out)
          && diff.out.includes(`\n# ${listed.length} names: ${notPassed} not passed (0 external)\n`), wrongDiff.join(" | ") || diff.out);
      fs.writeFileSync(path.join(tmp, "external.json"), JSON.stringify({ Label: "fx.label", EnvironmentVariables: { LANG: "en_US.UTF-8" } }));
      const externalPlist = path.join(tmp, "external.plist");
      spawnSync("plutil", ["-convert", "xml1", "-o", externalPlist, path.join(tmp, "external.json")]);
      const noFile = path.join(tmp, "none.env");
      fs.writeFileSync(noFile, "");
      const kept = gen(["--child-env-diff", "--env-file", noFile, "--plist", externalPlist, "--launchd-base"]);
      check("config-gen --child-env-diff: every external name passed is exit 0 with \"0 not passed (0 external)\"",
        kept.status === 0 && kept.byName.LANG === "plist external yes" && /^# \d+ names: 0 not passed \(0 external\)$/m.test(kept.out),
        kept.out);
      // An external name only an env file sets never reached a child, before 2.4a
      // or since: listed as not passed, never counted lost.
      const fileExternal = path.join(tmp, "file-external.env");
      fs.writeFileSync(fileExternal, "XDG_STATE_HOME=/fx/state\n");
      const fileOnly = gen(["--child-env-diff", "--env-file", fileExternal, "--plist", externalPlist, "--launchd-base"]);
      check("config-gen --child-env-diff: an external name only an env file sets is listed, not passed, never counted lost (exit 0)",
        fileOnly.status === 0 && fileOnly.byName.XDG_STATE_HOME === "file external no"
          && /^# \d+ names: 1 not passed \(0 external\)$/m.test(fileOnly.out), fileOnly.out);
    }
    const hints = gen(["--rename-hints", "--env-file", fxEnv, "--launchd-base"]);
    outputs.push(hints.out);
    check("config-gen --rename-hints: each older spelling with its canonical name and layer",
      hints.status === 0 && hints.byName.REPORT_VIEWER_TASKS === "-> SCRIPTORIUM_TASKS file"
        && hints.byName.REPORT_VIEWER_LAZY_SEED === "-> SCRIPTORIUM_LAZY_SEED file" && !("SCRIPTORIUM_NOTIF" in hints.byName),
      hints.out);
    // No command regenerates the checkout's files (2.3c; probe-env-example runs
    // that on a copy), so it is not run here.
    const usage = [gen(["--check", "--mode", "dev"]), gen(["--precheck", "--rename-hints"]), gen(["--precheck", "--bogus"]),
      gen(["--precheck", "--plist", ""])];
    check("config-gen: an input with --check, two commands, an unknown flag or an empty --plist exits 2", usage.every((run) => run.status === 2),
      usage.map((run) => run.status).join(","));
    check("config-gen never prints a value", outputs.every((out) => !out.includes(SENTINEL)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// --- (q) 2.12: the lint ban on process.env ------------------------------------------
// eslint.config.js's no-restricted-syntax rule, through ESLint's Node API on
// snippets (lintText writes nothing): each read form (a direct read, a
// destructuring, an alias of `process`, an import of node:process) fails in a
// root module, in src/ and in a plugin's server/** (whose timer block sets the
// same rule, 3.3), and passes in config/** and restart-preflight.js (the exempt
// readers) and in scripts/** (outside the rule).
{
  const { ESLint } = await import("eslint");
  const { PROCESS_ENV_MESSAGE } = await import(pathToFileURL(path.join(ROOT, "eslint.config.js")).href);
  const eslint = new ESLint({ cwd: ROOT });
  const banned = async (src, filePath) => {
    const [result] = await eslint.lintText(src, { filePath: path.join(ROOT, filePath) });
    return result.messages.filter((m) => m.ruleId === "no-restricted-syntax" && m.message === PROCESS_ENV_MESSAGE).length;
  };
  const FORMS = [
    ["a member read", "export const port = process.env.PORT;\n"],
    ["a computed member read", 'export const port = process["env"].PORT;\n'],
    ["a spread", "export const env = { ...process.env };\n"],
    ["a destructuring of process.env", "const { PORT } = process.env;\nexport const port = PORT;\n"],
    ["a destructuring of process", "const { env } = process;\nexport const port = env.PORT;\n"],
    ["a default parameter", "export function read(env = process.env) { return env.PORT; }\n"],
    ["a template-literal member read", "export const port = process[`env`].PORT;\n"],
    ["globalThis.process.env", "export const port = globalThis.process.env.PORT;\n"],
    ["process aliased", "const p = process;\nexport const port = p.env.PORT;\n"],
    ["an assignment destructuring", "let env;\n({ env } = process);\nexport const port = env.PORT;\n"],
    ["a parameter default destructuring", "export function read({ env } = process) { return env.PORT; }\n"],
    ["a named import from node:process", "import { env } from \"node:process\";\nexport const port = env.PORT;\n"],
    ["a default import from process", "import proc from \"process\";\nexport const port = proc.env.PORT;\n"],
    ["a dynamic import of node:process", "const { env } = await import(\"node:process\");\nexport const port = env.PORT;\n"],
  ];
  for (const [label, src] of FORMS) {
    const counts = await Promise.all(["fixture.js", "src/fixture/fixture.js", "plugins/zz/server/fixture.js", "config/fixture.js",
      "restart-preflight.js", "scripts/fixture.mjs"].map((file) => banned(src, file)));
    check(`2.12 lint ban: ${label} fails in a root module, src/ and a plugin's server/**, never in config/**, ` +
      "restart-preflight.js or scripts/**",
      counts.slice(0, 3).every((n) => n >= 1) && counts.slice(3).every((n) => n === 0), counts.join(","));
  }
  check("2.12 lint ban: process.argv and a local `env` are not process.env",
    await banned("export const args = process.argv;\nexport function f(env) { return env.PORT; }\n", "fixture.js") === 0);
}

// --- (t) 2.11: the structural mode and the upstream guard -----------------------
// resolveInstanceMode's and upstreamAllowed's truth tables (both pure: the
// checkout fact and the mode are injected), evaluated in a child that imports
// config.js over an empty env file (this probe imports no config.js).
{
  const tmp = tmpDir("config-upstream");
  try {
    const emptyFile = path.join(tmp, "empty.env");
    fs.writeFileSync(emptyFile, "");
    const ROOT_FX = "/fx/checkout";
    const MODE_CASES = [
      // [modeEnv, linked worktree?, fromEnvFile] -> [mode, source]
      [undefined, true, false, "dev", "inferred"], [undefined, false, false, "primary", "inferred"],
      ["", true, false, "dev", "inferred"], ["", false, false, "primary", "inferred"],
      ["primary", true, false, "primary", "env"], ["dev", false, false, "dev", "env"], ["probe", true, false, "probe", "env"],
      ["primary", false, true, "dev", "invalid"], ["dev", false, true, "dev", "env"],
      ["Primary", false, false, "dev", "invalid"], ["prod", true, false, "dev", "invalid"],
    ];
    const URLS = [undefined, "", "  ", "not a url", "https://slack.com/api", "wss://relay.example.workers.dev/relay/connect",
      "http://127.0.0.1:4100/api", " ws://localhost:4100/r ", "wss://[::1]:4100/r", "ws://user:pw@127.0.0.1:4100/r",
      "http://127.0.0.1:4100/r#frag", "ftp://127.0.0.1/x", "ws://127.0.0.2:4100/r", "http://localhost.example.com/r"];
    const LOOPBACK = new Set(["http://127.0.0.1:4100/api", " ws://localhost:4100/r ", "wss://[::1]:4100/r"]);
    const GUARD = [["primary", false], ["primary", true], ["dev", false], ["dev", true], ["dev", "1"], ["probe", false], ["probe", true]];
    const script = [
      `const c = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "config.js")).href)});`,
      `const linked = (file) => file === ${JSON.stringify(path.join(ROOT_FX, ".git"))};`,
      `const modes = ${JSON.stringify(MODE_CASES)}.map(([modeEnv, wt, fromEnvFile]) => {`,
      `  const got = c.resolveInstanceMode({ modeEnv: modeEnv ?? undefined, rootDir: ${JSON.stringify(ROOT_FX)}, gitIsFile: wt ? linked : () => false, fromEnvFile });`,
      "  return [got.mode, got.source];",
      "});",
      `const urls = ${JSON.stringify(URLS)};`,
      "const loopback = urls.map((url) => c.isLoopbackUrl(url ?? undefined));",
      `const guard = ${JSON.stringify(GUARD)}.map(([mode, devAllowUpstream]) => urls.map((url) => c.upstreamAllowed(url ?? undefined, { mode, devAllowUpstream })));`,
      "process.stdout.write(JSON.stringify({ modes, loopback, guard }));",
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: script, encoding: "utf8",
      env: { HOME: tmp, PATH: process.env.PATH || "", SCRIPTORIUM_ENV_FILES: emptyFile, SCRIPTORIUM_STATE_DIR: path.join(tmp, "state") },
    });
    let got = null;
    try {
      got = JSON.parse(child.stdout);
    } catch {
      /* reported below */
    }
    const modeBad = MODE_CASES.filter((row, i) => !same(got?.modes?.[i], row.slice(3)))
      .map((row, i) => `${JSON.stringify(row.slice(0, 3))}->${JSON.stringify(got?.modes?.[MODE_CASES.indexOf(row)])}`);
    check("2.11 resolveInstanceMode: unset or \"\" is dev in a linked worktree and primary elsewhere; a valid mode wins; " +
      "an env file's primary and any other value are dev/invalid",
      got !== null && modeBad.length === 0, (modeBad.join(" | ") || child.stderr || "").slice(0, 600));
    const loopBad = URLS.filter((url, i) => got?.loopback?.[i] !== LOOPBACK.has(url));
    check("2.11 isLoopbackUrl: http(s)/ws(s) to 127.0.0.1, localhost or [::1] only (trimmed); no userinfo, fragment, " +
      "other scheme, 127.0.0.2 or look-alike host",
      got !== null && loopBad.length === 0, JSON.stringify(loopBad));
    const guardBad = GUARD.flatMap(([mode, opt], g) => URLS.filter((url, i) => {
      const want = mode === "primary" || (mode === "dev" && opt === true) || LOOPBACK.has(url);
      return got?.guard?.[g]?.[i] !== want;
    }).map((url) => `${mode}/${JSON.stringify(opt)}:${JSON.stringify(url)}`));
    check("2.11 upstreamAllowed: the primary always; dev only with devAllowUpstream === true, else loopback; " +
      "a probe loopback only, whatever the opt-in",
      got !== null && guardBad.length === 0, guardBad.join(" | ").slice(0, 600));
    // The guard table (config/upstream.js): every credential (the schema's
    // secret rows plus the store-only google.refreshToken) is guarded exactly
    // once, each URL row is a url row, the relay's URL is a credential.
    {
      const { UPSTREAM_GUARDS, refusedUpstreams } = await import("../config/upstream.js");
      const { STORE_ONLY_KEYS } = await import("../config/secrets.js");
      const credentialKeys = [...SCHEMA.filter((row) => row.secret && !row.wire && !row.removed).map((row) => row.key), ...STORE_ONLY_KEYS].sort();
      const guarded = UPSTREAM_GUARDS.flatMap((guard) => guard.keys).sort();
      const urlRows = UPSTREAM_GUARDS.flatMap((guard) => guard.urlRows || []);
      check("2.11 UPSTREAM_GUARDS: every credential row is guarded exactly once; each URL row is a url-typed row (the relay's URL a credential)",
        same(guarded, credentialKeys) && urlRows.length >= 6 &&
          urlRows.every((key) => SCHEMA.find((row) => row.key === key)?.type === "url") &&
          UPSTREAM_GUARDS.filter((guard) => !guard.urlRows).every((guard) => credentialKeys.includes(guard.urlSecret)) &&
          Object.isFrozen(UPSTREAM_GUARDS),
        `${guarded.join(" ")} | ${credentialKeys.join(" ")}`);
      const held = new Set(["slack.userToken", "slack.relayUrl", "slack.relayToken", "linear.apiKey"]);
      const values = { "linear.apiUrl": "http://127.0.0.1:4100/graphql" };
      const refused = refusedUpstreams({
        value: (key) => values[key], secret: (key) => (key === "slack.relayUrl" ? "wss://relay.example.invalid/r" : held.has(key) ? "x" : undefined),
        allowed: (url) => url === "http://127.0.0.1:4100/graphql",
      });
      check("2.11 refusedUpstreams: only a refused guard that holds a key, with just its held keys (Linear's loopback URL passes; Socket Mode, Google and Anthropic hold none)",
        same(refused, [
          { integration: "Slack", what: "Web API", held: ["slack.userToken"] },
          { integration: "Slack", what: "events relay", held: ["slack.relayUrl", "slack.relayToken"] },
        ]), JSON.stringify(refused));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

finish("probe-config-schema");
