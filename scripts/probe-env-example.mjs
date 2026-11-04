// scripts/probe-env-example.mjs — pure drift probe over the two files generated
// from config/schema.js (phase 2 increment 2.3c; 1.15b before it): every env
// NAME the server modules read, and every REPORT_VIEWER_/SCRIPTORIUM_ name the
// shims read, is a schema row's spelling; the reference's "Exported to
// children" table equals the wire set generated from the spawn envs and the
// shims; .env.example lists only user and integration names an env file may
// set; and docs/reference/environment.md and .env.example both equal
// `npm run config:gen`'s rendering. No server, no network.
// Run: node scripts/probe-env-example.mjs
// The modules are source-globs.mjs's SERVER_GLOBS minus the Slack relay Worker,
// whose `env.X` are its wrangler bindings, not process env (phase 4 increment 4.1).
// That takes in every plugin's server side (plugins/index.js, plugins/*/manifest.js,
// plugins/*/server/**; phase 3 increment 3.3), held by a fixture checkout below.
//
// The SCRIPTORIUM_ alias layer (phase 1 increment 1.1): SCRIPTORIUM_X is the
// canonical spelling and REPORT_VIEWER_X its alias (the loader resolves either).
// A legacy read (env.REPORT_VIEWER_X, off ENV or envWithRows) is a row by either
// spelling; a canonical source name needs a row answering to it. New code
// reads a row (readRow("key"), no env name); phase 2 increment 2.12 deleted
// readEnv("X").
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";
import {
  EXAMPLE_FILE, REFERENCE_FILE, envNamesFromReference, exampleRows, renderEnvExample, renderEnvReference, rowSpellings,
  staleGenerated,
} from "./env-reference.mjs";
import { SCHEMA } from "../config/schema.js";

export const SCANNED_GLOBS = Object.freeze(SERVER_GLOBS.filter((glob) => !glob.startsWith("cloudflare/")));
export const scannedFiles = ({ cwd } = {}) => listFiles(SCANNED_GLOBS, { cwd });

// Names inherited from the process/OS, never our knobs — dropped from the source set.
const INHERITED = new Set(["PATH", "SHELL", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "XDG_STATE_HOME"]);

// Matches env.NAME and process.env.NAME. The dynamic process.env[key] (a computed
// member, no identifier) is not matched, so the loader's own read never counts.
const SOURCE_RE = /\b(?:process\.)?env\.([A-Z][A-Z0-9_]+)\b/g;

const CANONICAL_PREFIX = "SCRIPTORIUM_";
const LEGACY_PREFIX = "REPORT_VIEWER_";

// The legacy spelling of a knob name (an unprefixed name is its own): the key
// both spellings share. A bare prefix with no suffix is an ordinary name.
function knobOf(name) {
  if (name.startsWith(CANONICAL_PREFIX) && name.length > CANONICAL_PREFIX.length) {
    return LEGACY_PREFIX + name.slice(CANONICAL_PREFIX.length);
  }
  return name;
}

export function namesFromSourceText(text) {
  const out = new Set();
  for (const m of text.matchAll(SOURCE_RE)) out.add(m[1]);
  return out;
}

// The source names of a set of file texts, minus the inherited OS names.
export function sourceNamesFromTexts(texts) {
  const out = new Set();
  for (const text of texts) for (const n of namesFromSourceText(text)) out.add(n);
  for (const n of INHERITED) out.delete(n);
  return out;
}

export function envNamesFromSources(rootDir, { files = scannedFiles({ cwd: rootDir }) } = {}) {
  return sourceNamesFromTexts(files.map((file) => fs.readFileSync(path.join(rootDir, file), "utf8")));
}

// The REPORT_VIEWER_/SCRIPTORIUM_ names a shim reads (`$X`, `${X`, `env.X`):
// its other names are the shell's own or local variables.
const SHIM_RE = /(?:\$\{?|\benv\.)((?:REPORT_VIEWER|SCRIPTORIUM)_[A-Z0-9_]*[A-Z0-9])/g;
export function shimNamesFromText(text) {
  return new Set([...text.matchAll(SHIM_RE)].map((m) => m[1]));
}
export function shimNames(rootDir) {
  const out = new Set();
  const dir = path.join(rootDir, "scripts", "shims");
  for (const entry of fs.readdirSync(dir)) for (const n of shimNamesFromText(fs.readFileSync(path.join(dir, entry), "utf8"))) out.add(n);
  return out;
}

// The wire set generated from source: every REPORT_VIEWER_ (or SCRIPTORIUM_)
// name the server's spawn envs export (object-literal keys in terminal-host.js's
// terminalHostEnv and daemon spawn, agent-recovery.js's recovery env,
// agent-launch.js's launch env and claude-session-runner.js's child env) plus
// every one the shims read. The runner is the cswap-accounts plugin's root entry
// (3.18), absent from a published tree: there its names (RUNNER_ONLY_WIRE) are
// declared, not generated. probe-config-schema checks the schema against it too.
export const RUNNER_ONLY_WIRE = ["REPORT_VIEWER_CLAUDE_SESSION_GENERATION", "REPORT_VIEWER_CLAUDE_SESSION_SECRET"];
export function generatedWireNames(rootDir, { runner = fs.existsSync(path.join(rootDir, "claude-session-runner.js")) } = {}) {
  const out = shimNames(rootDir);
  for (const rel of ["terminal-host.js", "agent-recovery.js", "agent-launch.js", ...(runner ? ["claude-session-runner.js"] : [])]) {
    for (const m of fs.readFileSync(path.join(rootDir, rel), "utf8").matchAll(/\b((?:REPORT_VIEWER|SCRIPTORIUM)_[A-Z0-9_]*[A-Z0-9])\s*:/g)) out.add(m[1]);
  }
  return out;
}

// Every name a schema row answers to: an input row's spellings (a removed row's
// too: setting one is reported at boot), a wire row's name, an exportAs.
export function schemaNames(schema = SCHEMA) {
  const out = new Set();
  for (const row of schema) {
    if (row.wire) out.add(row.env);
    else for (const name of rowSpellings(row)) out.add(name);
    if (row.exportAs) out.add(row.exportAs);
  }
  return out;
}

// A .env.example entry line is `NAME=` or `# NAME=` (optionally with a trailing
// comment). Section headers and prose comments have no `[A-Z_]+=` and never match.
const EXAMPLE_RE = /^#?\s*([A-Z][A-Z0-9_]+)=/;

export function envNamesFromExample(text) {
  const out = new Set();
  for (const line of text.split("\n")) {
    const m = EXAMPLE_RE.exec(line);
    if (m) out.add(m[1]);
  }
  return out;
}

// Is a source name known (a name in the set)? Its own spelling always counts; a
// legacy REPORT_VIEWER_X read also counts by SCRIPTORIUM_X. A canonical source
// name needs its own entry.
export function isDocumented(name, exampleNames) {
  if (exampleNames.has(name)) return true;
  return name.startsWith(LEGACY_PREFIX) && name.length > LEGACY_PREFIX.length &&
    exampleNames.has(CANONICAL_PREFIX + name.slice(LEGACY_PREFIX.length));
}

// Compare source names against a name set; returns { missing, unused }. A name
// is in use when the source reads its knob in either spelling.
export function diffEnv(sourceNames, exampleNames) {
  const missing = [...sourceNames].filter((n) => !isDocumented(n, exampleNames)).sort();
  const readKnobs = new Set([...sourceNames].map(knobOf));
  const unused = [...exampleNames].filter((n) => !readKnobs.has(knobOf(n))).sort();
  return { missing, unused };
}

function selfTests() {
  // (1) source extraction: both env.X and process.env.X, the allowlist is a source concern.
  const s = namesFromSourceText(
    "const a = process.env.FOO_BAR; const b = env.BAZ; process.env[key]; env.lowercase;",
  );
  check("fixture: namesFromSourceText finds FOO_BAR + BAZ", s.has("FOO_BAR") && s.has("BAZ") && s.size === 2);
  // (2) `[shell-env-only` tagged + uncommented lines both parse; headers do not.
  const ex = envNamesFromExample(
    "# ===== Secrets =====\n# LINEAR_WORKSPACE=  [shell-env-only]\nSLACK_API_TOKEN=\n# a prose line\n",
  );
  check(
    "fixture: example parses tagged + uncommented names, skips headers/prose",
    ex.has("LINEAR_WORKSPACE") && ex.has("SLACK_API_TOKEN") && ex.size === 2,
  );
  // (3) a missing source name is reported.
  const { missing } = diffEnv(new Set(["A", "B", "C"]), new Set(["A", "B"]));
  check("fixture: a missing name is reported", missing.length === 1 && missing[0] === "C");
  // (4) a readRow("key") read names a row, never an env name (2.12 deleted readEnv).
  const r = namesFromSourceText("readRow(\"features.tasks\"); readRowText(\"host.cursorHooks\"); readEnv(\"OLD_KNOB\");");
  check("fixture: readRow/readRowText reads (and a stray readEnv) yield no env name", r.size === 0, [...r].join(", "));
  // (5) a legacy read is documented by either spelling, and that line is in use.
  for (const [label, line] of [["legacy", "REPORT_VIEWER_OLD_KNOB"], ["canonical", "SCRIPTORIUM_OLD_KNOB"]]) {
    const d = diffEnv(new Set(["REPORT_VIEWER_OLD_KNOB"]), new Set([line]));
    check(`fixture: a legacy REPORT_VIEWER_ read is documented by its ${label} line, which is not unused`,
      d.missing.length === 0 && d.unused.length === 0, JSON.stringify(d));
  }
  // (6) a canonical source name needs the canonical line: the legacy one does
  // not count (but is still the same knob, so it is not reported unused).
  {
    const d = diffEnv(new Set(["SCRIPTORIUM_NEW_KNOB"]), new Set(["REPORT_VIEWER_NEW_KNOB"]));
    check("fixture: a canonical source name is missing unless SCRIPTORIUM_X is listed",
      JSON.stringify(d.missing) === JSON.stringify(["SCRIPTORIUM_NEW_KNOB"]) && d.unused.length === 0, JSON.stringify(d));
    const ok = diffEnv(new Set(["SCRIPTORIUM_NEW_KNOB"]), new Set(["SCRIPTORIUM_NEW_KNOB"]));
    check("fixture: a canonical source name is documented by its SCRIPTORIUM_X line", ok.missing.length === 0 && ok.unused.length === 0);
  }
  // (7) a canonical example line with no read in either spelling is unused.
  {
    const d = diffEnv(new Set(["REPORT_VIEWER_OLD_KNOB"]), new Set(["SCRIPTORIUM_OLD_KNOB", "SCRIPTORIUM_GONE_KNOB"]));
    check("fixture: an example line whose knob nobody reads is unused (either spelling)",
      JSON.stringify(d.unused) === JSON.stringify(["SCRIPTORIUM_GONE_KNOB"]) && d.missing.length === 0, JSON.stringify(d));
  }
  // (8) inherited OS names are never knobs (LC_ALL and XDG_STATE_HOME included).
  {
    const n = sourceNamesFromTexts([
      "process.env.LC_ALL; process.env.XDG_STATE_HOME; process.env.HOME;",
      "process.env.REPORT_VIEWER_OLD_KNOB; env.SCRIPTORIUM_NEW_KNOB;",
    ]);
    check("fixture: inherited names (LC_ALL, XDG_STATE_HOME, HOME) leave the source set",
      n.size === 2 && n.has("REPORT_VIEWER_OLD_KNOB") && n.has("SCRIPTORIUM_NEW_KNOB"), [...n].join(", "));
  }
  // (9) the reference documents the names in a table row's first two columns
  // (an escaped \| stays inside its cell), never prose or a description.
  {
    const r = envNamesFromReference([
      "Prose names `SCRIPTORIUM_PROSE` and a list:",
      "- `SCRIPTORIUM_LISTED`: a shell-only bullet",
      "| `SCRIPTORIUM_ROW` | `REPORT_VIEWER_ROW`, `ROW_ALIAS` | one of a\\|b | — | shell | mentions `SCRIPTORIUM_DESC` |",
    ].join("\n"));
    check("fixture: the reference's names are its table rows' Name and Also columns",
      [...r].sort().join(",") === "REPORT_VIEWER_ROW,ROW_ALIAS,SCRIPTORIUM_ROW", [...r].join(", "));
  }
  // (10) .env.example is user-scope only: a user or integration row an env file
  // may set, by any spelling; a shell-only, tuning, test, wire, removed or
  // unknown name is a violation.
  {
    const schema = [
      { env: "SCRIPTORIUM_USER_KNOB", aliases: ["REPORT_VIEWER_USER_KNOB"], scope: "user", sources: ["process", "file"] },
      { env: "SLACK_TOKEN_X", aliases: [], scope: "integration", sources: ["process", "file"], secret: true },
      { env: "PORT_X", aliases: [], scope: "user", sources: ["process"] },
      { env: "SCRIPTORIUM_TUNE", aliases: [], scope: "tuning", sources: ["process", "file"] },
      { env: "SCRIPTORIUM_SEAM", aliases: [], scope: "test", sources: ["process", "file"] },
      { env: "REPORT_VIEWER_WIRE_X", aliases: [], wire: true },
      { env: "SCRIPTORIUM_GONE", aliases: [], removed: "gone", scope: "user", sources: ["process", "file"] },
    ];
    const bad = exampleScopeViolations(new Set([
      "REPORT_VIEWER_USER_KNOB", "SLACK_TOKEN_X", "PORT_X", "SCRIPTORIUM_TUNE", "SCRIPTORIUM_SEAM",
      "REPORT_VIEWER_WIRE_X", "SCRIPTORIUM_GONE", "NOT_A_ROW",
    ]), schema);
    check("fixture: .env.example takes user/integration env-file names in any spelling, and flags the rest",
      bad.join(",") === "NOT_A_ROW,PORT_X,REPORT_VIEWER_WIRE_X,SCRIPTORIUM_GONE,SCRIPTORIUM_SEAM,SCRIPTORIUM_TUNE", bad.join(", "));
  }
  // (11) a <placeholder> outside a code span is escaped (Markdown would drop it
  // as an HTML tag), and an input row's exportAs is listed as exported.
  {
    const text = renderEnvReference([
      { env: "SCRIPTORIUM_DIR_X", aliases: [], type: "path", scope: "user", sources: ["process", "file"],
        exportAs: "REPORT_VIEWER_REAL_X", doc: "Unset: <state dir>/x, `<kept>`" },
      { env: "SCRIPTORIUM_SHELL_X", aliases: [], type: "bool", scope: "internal", sources: ["process"], doc: "unset: <checkout>/y" },
      { env: "REPORT_VIEWER_WIRE_Y", wire: true, doc: "a wire name" },
    ]);
    const bare = text.split("\n").flatMap((line) => line.split(/`[^`]*`/)).filter((part) => /<[A-Za-z]/.test(part));
    const exported = text.slice(text.indexOf("## Exported to children"));
    check("fixture: the reference escapes a bare <placeholder> and lists an exportAs name as exported",
      !bare.length && text.includes("&lt;state dir>") && text.includes("`<kept>`")
        && /\| `REPORT_VIEWER_REAL_X` \| The resolved `SCRIPTORIUM_DIR_X`/.test(exported) && exported.includes("`REPORT_VIEWER_WIRE_Y`"),
      bare.join(" / "));
  }
  // (12) a plugin's server side is scanned: the generated index, a manifest and
  // server/** at any depth, in a fixture checkout (git lists its files).
  {
    const fixture = fs.realpathSync(tmpDir("env-example"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: fixture });
      for (const [file, text] of Object.entries({
        "plugins/index.js": "export const n = process.env.ZZ_INDEX_KNOB;\n",
        "plugins/zz/manifest.js": "export const on = (env) => env.SCRIPTORIUM_ZZ_MANIFEST_KNOB;\n",
        "plugins/zz/server/index.js": "export const a = process.env.ZZ_SERVER_KNOB;\n",
        "plugins/zz/server/lib/deep.js": "export const b = (env) => env.ZZ_DEEP_KNOB;\n",
      })) {
        fs.mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
        fs.writeFileSync(path.join(fixture, file), text);
      }
      const names = envNamesFromSources(fixture);
      check("fixture: a plugin's index, manifest and server/** modules are scanned for env names",
        ["ZZ_INDEX_KNOB", "SCRIPTORIUM_ZZ_MANIFEST_KNOB", "ZZ_SERVER_KNOB", "ZZ_DEEP_KNOB"].every((n) => names.has(n)) && names.size === 4,
        [...names].join(", "));
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
}

// The 2.3c self-tests: the shim scan, schemaNames, the template and the
// generated-file check.
function generatedSelfTests() {
  // (13) a shim's REPORT_VIEWER_/SCRIPTORIUM_ reads count, in every form; its
  // other names (the shell's, local variables) do not.
  {
    const n = shimNamesFromText('a="$REPORT_VIEWER_A_X"; b="${SCRIPTORIUM_B_X:-}"; c = env.REPORT_VIEWER_C_X; "$PATH" "$REAL_CLAUDE" ${HOME}');
    check("fixture: shim reads of REPORT_VIEWER_/SCRIPTORIUM_ names ($X, ${X, env.X) count, the rest do not",
      [...n].sort().join(",") === "REPORT_VIEWER_A_X,REPORT_VIEWER_C_X,SCRIPTORIUM_B_X", [...n].join(", "));
  }
  // (14) a row answers to its spellings (a removed row's too), a wire row to
  // its name, an exportAs to that name; nothing else.
  {
    const names = schemaNames([
      { env: "SCRIPTORIUM_IN_X", aliases: ["OLD_IN_X"], scope: "user", sources: ["process", "file"], exportAs: "REPORT_VIEWER_REAL_IN_X" },
      { env: "SCRIPTORIUM_GONE_X", aliases: [], removed: "gone" },
      { env: "REPORT_VIEWER_WIRE_X", aliases: [], wire: true },
    ]);
    check("fixture: schemaNames is every spelling, removed rows', wire names and exportAs",
      [...names].sort().join(",") === ["OLD_IN_X", "REPORT_VIEWER_GONE_X", "REPORT_VIEWER_IN_X", "REPORT_VIEWER_REAL_IN_X",
        "REPORT_VIEWER_WIRE_X", "SCRIPTORIUM_GONE_X", "SCRIPTORIUM_IN_X"].join(","), [...names].join(", "));
  }
  // (15) the template: only user and integration rows an env file may set,
  // each a commented-out empty NAME= line under its note (wrapped at 79
  // columns, a credential and a fileModes row marked), grouped by key.
  {
    const long = "A long note that has to wrap. ".repeat(6).trim();
    const text = renderEnvExample([
      { key: "paths.x", env: "SCRIPTORIUM_EX_PATH", aliases: [], scope: "user", sources: ["process", "file"], doc: long },
      { key: "slack.token", env: "EX_TOKEN", aliases: [], scope: "integration", sources: ["process", "file"], secret: true, doc: "A token" },
      { key: "integrations.ex.enabled", env: "SCRIPTORIUM_EX_ON", aliases: [], scope: "integration", sources: ["process", "file"],
        fileModes: ["primary"], doc: "Turns ex on; unset: off." },
      { key: "instance.x", env: "SCRIPTORIUM_EX_SHELL", aliases: [], scope: "user", sources: ["process"], doc: "shell only" },
      { key: "tuning.x", env: "SCRIPTORIUM_EX_TUNE", aliases: [], scope: "tuning", sources: ["process", "file"], doc: "tuning" },
      { key: "wire.x", env: "REPORT_VIEWER_EX_WIRE", aliases: [], wire: true, doc: "wire" },
    ]);
    const lines = text.split("\n");
    const entries = lines.filter((line) => /^#?\s*[A-Z][A-Z0-9_]+=/.test(line));
    const at = (name) => lines.indexOf(`# ${name}=`);
    check("fixture: the template lists exactly the user/integration env-file rows, each a commented-out empty NAME= line",
      entries.join("|") === "# SCRIPTORIUM_EX_PATH=|# EX_TOKEN=|# SCRIPTORIUM_EX_ON=", entries.join(" | "));
    check("fixture: each entry's note is the comment block right above it, wrapped at 79 columns",
      lines.every((line) => line.length <= 79) && lines[at("SCRIPTORIUM_EX_PATH") - 1].startsWith("# ")
        && lines.slice(at("SCRIPTORIUM_EX_PATH") - 3, at("SCRIPTORIUM_EX_PATH")).join(" ").includes("A long note that has to wrap."),
      lines.slice(Math.max(0, at("SCRIPTORIUM_EX_PATH") - 4), at("SCRIPTORIUM_EX_PATH") + 1).join(" / "));
    const marked = text.includes("# A token. A credential (also read from the state dir's secrets.json).")
      && text.includes("# Turns ex on; unset: off. Read from an env file only on a primary instance.");
    check("fixture: a credential and a fileModes row are marked (a period closes an unpunctuated doc first)",
      marked, marked ? "" : text.slice(-400));
    check("fixture: the template groups each scope's rows by their key's first segment",
      ["# === Settings", "# --- paths ---", "# === Integrations", "# --- slack ---", "# --- integrations ---"]
        .map((head) => lines.findIndex((line) => line.startsWith(head))).every((i, n, all) => i >= 0 && (n === 0 || i > all[n - 1])));
  }
  // (16) staleGenerated names each generated file that differs from the
  // schema's rendering, a missing one included.
  {
    const fixture = fs.realpathSync(tmpDir("env-generated"));
    try {
      const both = staleGenerated(fixture);
      fs.mkdirSync(path.join(fixture, path.dirname(REFERENCE_FILE)), { recursive: true });
      fs.writeFileSync(path.join(fixture, REFERENCE_FILE), renderEnvReference());
      fs.writeFileSync(path.join(fixture, EXAMPLE_FILE), `${renderEnvExample()}# SCRIPTORIUM_HAND_EDIT=\n`);
      const one = staleGenerated(fixture);
      fs.writeFileSync(path.join(fixture, EXAMPLE_FILE), renderEnvExample());
      const none = staleGenerated(fixture);
      check("fixture: staleGenerated names a missing or hand-edited generated file, and none once both match",
        both.join(",") === `${REFERENCE_FILE},${EXAMPLE_FILE}` && one.join(",") === EXAMPLE_FILE && none.length === 0,
        JSON.stringify({ both, one, none }));
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
  // (17) npm run config:gen on a copy (its ROOT is its own checkout, so the two
  // scripts are copied and config/ linked): --check exits 1 while a file is
  // missing, no command writes both, then --check exits 0.
  {
    const fixture = fs.realpathSync(tmpDir("config-gen-write"));
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      fs.mkdirSync(path.join(fixture, "scripts"));
      for (const name of ["config-gen.mjs", "env-reference.mjs"]) fs.copyFileSync(path.join(here, name), path.join(fixture, "scripts", name));
      fs.symlinkSync(path.join(here, "..", "config"), path.join(fixture, "config"));
      const gen = (...args) => spawnSync(process.execPath, [path.join(fixture, "scripts", "config-gen.mjs"), ...args],
        { encoding: "utf8", env: { PATH: process.env.PATH || "", HOME: fixture } });
      const before = gen("--check");
      const write = gen();
      const after = gen("--check");
      const files = [REFERENCE_FILE, EXAMPLE_FILE].map((rel) => fs.readFileSync(path.join(fixture, rel), "utf8"));
      check("fixture: config:gen --check exits 1 on a missing file, no command writes both renderings, --check then exits 0",
        before.status === 1 && /stale: .*\.env\.example/.test(before.stderr) && write.status === 0 && after.status === 0
          && files[0] === renderEnvReference() && files[1] === renderEnvExample(),
        [before, write, after].map((run) => `${run.status} ${run.stdout}${run.stderr}`.trim()).join(" | "));
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
}

// The .env.example names that are not user-scope: no input row of scope user or
// integration, readable from an env file, answers to that spelling.
export function exampleScopeViolations(exampleNames, schema = SCHEMA) {
  const allowed = new Set();
  for (const row of schema) {
    if (row.wire || row.removed || !["user", "integration"].includes(row.scope)) continue;
    if (!(row.sources || []).includes("file")) continue;
    for (const name of rowSpellings(row)) allowed.add(name);
  }
  return [...exampleNames].filter((name) => !allowed.has(name)).sort();
}

// The names in the first column of the reference's "Exported to children" table.
export function exportedNamesFromReference(text) {
  const start = text.indexOf("## Exported to children");
  if (start < 0) return new Set();
  const end = text.indexOf("\n## ", start + 1);
  const out = new Set();
  for (const line of text.slice(start, end < 0 ? undefined : end).split("\n")) {
    const m = /^\| `([A-Z][A-Z0-9_]+)` \|/.exec(line);
    if (m) out.add(m[1]);
  }
  return out;
}

export function runProbe(rootDir) {
  selfTests();
  generatedSelfTests();
  const known = schemaNames();
  const source = envNamesFromSources(rootDir);
  const { missing } = diffEnv(source, known);
  check(`every one of the ${source.size} env names the server modules read is a config/schema.js row`, missing.length === 0,
    missing.length ? `no row: ${missing.join(", ")}` : "");
  const shims = shimNames(rootDir);
  const shimMissing = [...shims].filter((n) => !isDocumented(n, known)).sort();
  check(`every one of the ${shims.size} REPORT_VIEWER_/SCRIPTORIUM_ names scripts/shims/* read is a config/schema.js row`,
    shimMissing.length === 0, shimMissing.length ? `no row: ${shimMissing.join(", ")}` : "");

  const referencePath = path.join(rootDir, REFERENCE_FILE);
  const referenceText = fs.existsSync(referencePath) ? fs.readFileSync(referencePath, "utf8") : "";
  const exported = exportedNamesFromReference(referenceText);
  const generated = generatedWireNames(rootDir);
  const hasRunner = fs.existsSync(path.join(rootDir, "claude-session-runner.js"));
  const unlisted = [...generated].filter((n) => !exported.has(n)).sort();
  const extra = [...exported].filter((n) => !generated.has(n) && (hasRunner || !RUNNER_ONLY_WIRE.includes(n))).sort();
  check(`${REFERENCE_FILE}'s exported names equal the ${generated.size} generated from the spawn envs and the shims`,
    unlisted.length === 0 && extra.length === 0,
    `${unlisted.length ? `not listed: ${unlisted.join(", ")}` : ""}${extra.length ? ` not exported: ${extra.join(", ")}` : ""}`);
  // Names only: the template's link to the reference is its own text.
  const allNames = envNamesFromReference(referenceText);
  check(`${REFERENCE_FILE} documents every schema name`, [...known].every((n) => allNames.has(n)),
    [...known].filter((n) => !allNames.has(n)).join(", "));

  const examplePath = path.join(rootDir, EXAMPLE_FILE);
  const example = envNamesFromExample(fs.existsSync(examplePath) ? fs.readFileSync(examplePath, "utf8") : "");
  const offScope = exampleScopeViolations(example);
  check(".env.example lists only user-scope names an env file may set (schema scope user or integration)",
    offScope.length === 0, offScope.length ? `not user-scope: ${offScope.join(", ")}` : "");
  const wanted = exampleRows().map((row) => row.env);
  const unlistedRows = wanted.filter((n) => !example.has(n));
  check(`.env.example lists each of the ${wanted.length} user and integration rows an env file may set`,
    unlistedRows.length === 0, unlistedRows.join(", "));
  const stale = staleGenerated(rootDir);
  check(`${REFERENCE_FILE} and ${EXAMPLE_FILE} equal npm run config:gen's output`, stale.length === 0,
    stale.length ? `stale: ${stale.join(", ")} (run npm run config:gen)` : "");
  // No "listed but unread" warning: the credentials and most knobs are read
  // through the schema loader (readRow, SECRETS), which this scan cannot see.
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runProbe(process.cwd());
  finish("probe-env-example");
}
