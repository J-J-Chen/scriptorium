#!/usr/bin/env node
// Renders the two files generated from the typed schema (config/schema.js):
// docs/reference/environment.md, the full environment reference (phase 1
// increment 1.15b), and .env.example, the template of every user and
// integration name an env file may set (phase 2 increment 2.3c).
//
//   npm run config:gen                      regenerate both (scripts/config-gen.mjs)
//   npm run config:gen -- --check           exit 1 when either is stale
//   node scripts/env-reference.mjs --write|--check   the same, kept for old notes
//
// probe-env-example runs the same check, so a schema row added without a
// regeneration fails the unit tier.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { schemaWireNames } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";

export const REFERENCE_FILE = path.join("docs", "reference", "environment.md");
export const EXAMPLE_FILE = ".env.example";

const SCOPE_SECTIONS = [
  ["user", "Settings", "What most installs set: ports, paths, agent binaries and the opt-in features."],
  ["integration", "Integrations", "Credentials and switches for Slack, Linear, Gmail, GitHub Reviews, usage reads and the desktop apps. The in-app Connect forms store the credentials in the state dir's secrets.json."],
  ["tuning", "Tuning", "Timers, caps and thresholds. The defaults are what the app is tested with; change one only to work around a measured problem."],
  ["internal", "Internal", "Hosting and wiring knobs the scripts and the service set. Not a supported way to configure an install."],
  ["test", "Test seams", "Fixtures, fake binaries and loopback URLs the probes inject. Never set one outside a probe or a dev instance."],
];

// Markdown reads a bare <placeholder> as an HTML tag and drops it, so a `<`
// outside a code span is written as &lt;.
const plain = (text) => String(text).split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : part.replace(/</g, "&lt;"))).join("");
const cell = (text) => plain(text).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");
const code = (text) => `\`${text}\``;

function otherSpelling(name) {
  if (name.startsWith("SCRIPTORIUM_") && name.length > 12) return `REPORT_VIEWER_${name.slice(12)}`;
  if (name.startsWith("REPORT_VIEWER_") && name.length > 14) return `SCRIPTORIUM_${name.slice(14)}`;
  return null;
}

// Every spelling a row answers to, canonical first: its aliases, then the
// other-prefix twin of each prefixed name the loader also takes.
export function rowSpellings(row) {
  const out = [row.env, ...(row.aliases || [])];
  if (!row.wire) for (const name of [...out]) { const twin = otherSpelling(name); if (twin) out.push(twin); }
  return [...new Set(out)];
}

function shown(value) {
  if (Array.isArray(value)) return value.length ? value.join(":") : "(empty)";
  if (value === "") return "(empty)";
  return String(value);
}

function typeCell(row) {
  if (row.parse) return `${row.type} (custom parse)`;
  if (row.type === "enum") return `one of ${row.values.join(", ")}`;
  const range = row.min != null || row.max != null ? ` ${row.min ?? ""}..${row.max ?? ""}` : "";
  const sep = row.type === "list" ? ` (${row.separator || ":"}-separated)` : "";
  return `${row.type}${range}${sep}`;
}

function whereCell(row) {
  if (!(row.sources || []).includes("file")) return "**shell only**";
  if (row.fileModes) return `shell or env file (env file: ${row.fileModes.join(", ")} only)`;
  return "shell or env file";
}

function marks(row) {
  const out = [];
  if (row.secret) out.push("secret");
  if (row.isolation) out.push("isolation key");
  if (row.external) out.push("owned by the OS or another tool");
  return out.length ? ` *(${out.join("; ")})*` : "";
}

const byName = (a, b) => (a.env < b.env ? -1 : a.env > b.env ? 1 : 0);

function inputTable(rows) {
  const lines = ["| Name | Also read as | Type | Default | Where | Description |", "|---|---|---|---|---|---|"];
  for (const row of [...rows].sort(byName)) {
    const also = rowSpellings(row).slice(1).map(code).join(", ") || "—";
    // A budget row's legacyDefault (5.13, D16) follows its default.
    const legacy = row.legacyDefault !== undefined ? ` (${code(shown(row.legacyDefault))} on an install from before 5.13)` : "";
    const def = "default" in row && row.default !== undefined ? `${code(shown(row.default))}${legacy}` : "—";
    lines.push(`| ${code(row.env)} | ${also} | ${cell(typeCell(row))} | ${cell(def)} | ${whereCell(row)} | ${cell(row.doc)}${marks(row)} |`);
  }
  return lines.join("\n");
}

const PREAMBLE = `# Environment reference

Generated from \`config/schema.js\` by \`npm run config:gen\`; do not edit it
by hand. \`probe-env-example\` fails when it is stale. The template for your
\`.env.local\` is [\`.env.example\`](../../.env.example), generated with it: the
setting and integration names an env file may set. This page lists every name
the app reads, exports to the shells and agents it starts, or no longer reads.

## How a value is read

- **Two spellings.** Every \`SCRIPTORIUM_X\` also reads as \`REPORT_VIEWER_X\`, the
  older spelling, in the shell and in an env file alike. Set one spelling per
  name: when one layer (the shell, or one env file) sets both and they differ,
  the \`SCRIPTORIUM_\` value wins with a warning, and for an *isolation key* the
  server refuses to start. Across layers the order below decides, whatever the
  spelling. Unprefixed names (\`PORT\`, \`SLACK_API_TOKEN\`, ...) have one
  spelling plus any listed alias.
- **Precedence.** The process environment (your shell, or the service's plist)
  beats the env files, in either spelling, and an already-set variable wins
  even when it is empty (\`""\`). The env files are \`.env.local\`, then
  \`.env\`, in the checkout (\`SCRIPTORIUM_ENV_FILES\` names others). An unset
  name takes its default, and so does a value its type refuses, with a warning.
- **Credentials** (the rows marked *secret*) are read from the shell, then the
  env files (the primary instance only), then \`secrets.json\` in the state
  dir, which the server fills once from \`.env.local\`. So deleting or
  blanking a credential's env line does not disconnect it: the stored copy
  stays in use. \`node scripts/secrets.mjs status\` names the layer each one
  comes from; to drop a stored one, delete its key from \`secrets.json\` while
  the server is stopped.
- **Env-file syntax.** A value runs to the end of its line. In an unquoted
  value a \`#\` at the start or after whitespace starts a comment (\`FOO=1 # on\`
  is \`1\`; \`FOO=a#b\` is \`a#b\`). One surrounding quote pair is stripped and its
  inside kept, \`#\` included.
- **Restart** the server after an edit: \`scripts/server.sh restart\` checks
  that the code loads, then restarts.
- **What children see.** No name an env file sets, no credential and no
  \`SCRIPTORIUM_\`/\`REPORT_VIEWER_\` name of yours reaches the shells and agents
  the app starts; the names under "Exported to children" below are the ones
  the app sets there itself, among them the resolved agent CLI paths as
  \`REPORT_VIEWER_REAL_CLAUDE\`, \`REPORT_VIEWER_REAL_CODEX\` and
  \`REPORT_VIEWER_REAL_AGENT\`.
- **Turning a feature on.** A yes/no flag reads \`1\`, \`true\`, \`on\` or \`yes\`
  (any case) as on and \`0\`, \`false\`, \`off\` or \`no\` as off; any other
  value is a warning and the flag keeps its default. The features that reach
  outside the app (another app's data, the Keychain, a real account, other
  processes, the Mac's sleep) default to off; the few that are on by default
  say so in their description. \`SCRIPTORIUM_SLEEP_INHIBITOR\` is not a yes/no
  flag: it takes \`1\` or \`ac\`, or \`display\`.

## Shell-only names

These names are never read from an env file: \`.env.local\` is shared by every
worktree of a checkout and read by every dev and probe server, so a line there
would point them all at one state dir, open a competing Slack connection, aim
the leak sweep at the live terminals or run agents with permissions bypassed.
Set them in the shell that starts the server, or in the service's plist. An
env-file line for one is ignored with a warning, and \`probe-config-env\` also
fails when the checkout's \`.env.local\` sets one.

SHELL_ONLY_LIST

## Instance mode (\`SCRIPTORIUM_MODE\`)

One server owns a state dir, and its mode says whether it may reach live state:

- \`primary\`: your everyday instance. It reads credentials and integration
  lines from the env files, connects to Slack and runs the opt-in features you
  turned on.
- \`dev\`: an isolated instance (\`scripts/dev.sh\` sets it). It ignores the env
  files' credential and integration lines, reaches only loopback upstreams
  (unless its shell sets \`SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1\`), and most opt-in
  features also need their test seam (a fixture or a fake binary) to run there.
  \`SCRIPTORIUM_CODEX_LIVE_USAGE\` has no seam and reads your real account on
  any instance (set it in the primary's plist, not \`.env.local\`). The top bar
  shows a \`dev\` badge that names what is off.
- \`probe\`: what the probe harness sets; like \`dev\`, and only loopback
  upstreams, ever.

Unset or empty, the mode is structural: \`dev\` when the server runs from a
linked git worktree (its \`.git\` is a file), else \`primary\`. Any other value
runs as \`dev\` with a warning. It is a shell-only name, so a worktree that
shares your \`.env.local\` can never claim to be the primary. The server logs
\`[boot] instance mode=<m> source=<s> port=<p>\` and serves the mode and its
reason at \`/api/config\` (\`instance\`).
`;

// The wire set load.js declares: each wire row under its own name, and each
// input row's resolved value under its exportAs.
function exportedTable(schema) {
  const lines = ["| Name | Description |", "|---|---|"];
  for (const name of [...schemaWireNames(schema)].sort()) {
    const row = schema.find((r) => (r.wire ? r.env : r.exportAs) === name);
    lines.push(`| ${code(name)} | ${cell(row.wire ? row.doc : `The resolved ${code(row.env)}. ${row.doc}`)} |`);
  }
  return lines.join("\n");
}

function removedTable(rows) {
  const lines = ["| Name | Also | Why |", "|---|---|---|"];
  for (const row of [...rows].sort(byName)) {
    lines.push(`| ${code(row.env)} | ${rowSpellings(row).slice(1).map(code).join(", ") || "—"} | ${cell(row.removed)} |`);
  }
  return lines.join("\n");
}

export function renderEnvReference(schema = SCHEMA) {
  const inputs = schema.filter((row) => !row.wire && !row.removed);
  const known = new Set(SCOPE_SECTIONS.map(([scope]) => scope));
  const stray = inputs.filter((row) => !known.has(row.scope));
  if (stray.length) throw new Error(`env-reference: rows with no known scope: ${stray.map((row) => row.env).join(", ")}`);
  const shellOnly = inputs.filter((row) => !(row.sources || []).includes("file")).sort(byName);
  const parts = [PREAMBLE.replace("SHELL_ONLY_LIST", shellOnly.map((row) => `- ${code(row.env)}: ${plain(row.doc)}`).join("\n"))];
  for (const [scope, title, blurb] of SCOPE_SECTIONS) {
    const rows = inputs.filter((row) => row.scope === scope);
    parts.push(`## ${title}\n\n${blurb}\n\n${inputTable(rows)}\n`);
  }
  parts.push(`## Exported to children\n\nNames the server sets in the environment of the shells, daemons and agent helpers it starts (one spelling each). Most are outputs only: setting one yourself has no effect on the server. One described as "The resolved \`X\`" carries that setting's value and is also read as a spelling of \`X\`.\n\n${exportedTable(schema)}\n`);
  parts.push(`## No longer read\n\nSetting one of these prints the reason at boot.\n\n${removedTable(schema.filter((row) => row.removed))}\n`);
  return parts.join("\n");
}

// --- .env.example (2.3c) --------------------------------------------------------

// The rows the template lists: user and integration inputs an env file may set.
export function exampleRows(schema = SCHEMA) {
  return schema.filter((row) => !row.wire && !row.removed && ["user", "integration"].includes(row.scope)
    && (row.sources || []).includes("file"));
}

// `# `-prefixed lines of at most 79 columns (a longer word keeps its own line).
function commentLines(text) {
  const lines = [];
  let line = "#";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line !== "#" && line.length + 1 + word.length > 79) {
      lines.push(line);
      line = "#";
    }
    line += ` ${word}`;
  }
  if (line !== "#") lines.push(line);
  return lines.join("\n");
}

const banner = (title) => `# === ${title} ${"=".repeat(Math.max(3, 72 - title.length))}`;

function exampleNote(row) {
  const marks = [];
  if (row.secret) marks.push("A credential (also read from the state dir's secrets.json).");
  if (row.fileModes) marks.push(`Read from an env file only on a ${row.fileModes.join(" or ")} instance.`);
  if (!marks.length) return row.doc;
  return [/[.!?)]$/.test(row.doc.trim()) ? row.doc.trim() : `${row.doc.trim()}.`, ...marks].join(" ");
}

const EXAMPLE_PREAMBLE = `# .env.example — a starting .env.local. Generated from config/schema.js by
# \`npm run config:gen\`; do not edit it by hand (probe-env-example fails when it
# is stale). It lists every setting and integration name an env file may set;
# docs/reference/environment.md lists every name the app reads, with its type,
# default and where it may be set.
#
# Copy it (\`cp .env.example .env.local\`; .env.local is git-ignored), uncomment
# what you need and give it a value, then restart: \`scripts/server.sh restart\`
# checks that the code loads, then restarts. Every line is commented out: an
# uncommented empty value is not the same as no line (it hides .env's line,
# and a few names read it as "none").
#
# A value runs to the end of its line. In an unquoted value a \`#\` at the start
# or after whitespace starts a comment (\`KEY=1   # on\` reads as 1); quote a
# value that holds " #". Each SCRIPTORIUM_X also reads as REPORT_VIEWER_X, the
# older spelling: set one. A variable already set in the shell that starts the
# server wins over this file, even when it is empty. A yes/no flag takes 1 (on)
# or 0 (off).
#
# Some names are never read from this file, because every worktree and probe
# server reads it too: PORT, SCRIPTORIUM_STATE_DIR, SCRIPTORIUM_MODE and the
# rest under "Shell-only names" in the reference. Set those in the shell or in
# the service's plist. The in-app Connect forms store credentials in the state
# dir's secrets.json, not here. A non-empty line here wins over a Connect,
# which is refused (naming the line) until you remove it and restart.
`;

// Each scope a section, each key's first segment a group (in schema order),
// each row its note above a commented-out, empty \`NAME=\` line.
export function renderEnvExample(schema = SCHEMA) {
  const parts = [EXAMPLE_PREAMBLE];
  for (const [scope, title, blurb] of SCOPE_SECTIONS) {
    const rows = exampleRows(schema).filter((row) => row.scope === scope);
    if (!rows.length) continue;
    parts.push(`${banner(title)}\n${commentLines(blurb)}\n`);
    const groups = new Map();
    for (const row of rows) {
      const group = String(row.key).split(".")[0];
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(row);
    }
    for (const [group, list] of groups) {
      parts.push(`# --- ${group} ---\n\n${list.map((row) => `${commentLines(exampleNote(row))}\n# ${row.env}=\n`).join("\n")}`);
    }
  }
  return parts.join("\n");
}

// --- writing and checking both files ------------------------------------------

export const GENERATED_FILES = Object.freeze([
  [REFERENCE_FILE, renderEnvReference],
  [EXAMPLE_FILE, renderEnvExample],
]);

// The generated files whose text in `rootDir` differs from the schema's rendering.
export function staleGenerated(rootDir, schema = SCHEMA) {
  return GENERATED_FILES.filter(([rel, render]) => {
    const file = path.join(rootDir, rel);
    return (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "") !== render(schema);
  }).map(([rel]) => rel);
}

// Rewrites the stale ones; returns their paths.
export function writeGenerated(rootDir, schema = SCHEMA) {
  const stale = staleGenerated(rootDir, schema);
  for (const [rel, render] of GENERATED_FILES) {
    if (!stale.includes(rel)) continue;
    fs.mkdirSync(path.dirname(path.join(rootDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(rootDir, rel), render(schema));
  }
  return stale;
}

// The names a reference text documents: every backticked NAME in a table
// row's first two columns.
export function envNamesFromReference(text) {
  const out = new Set();
  for (const line of text.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cols = line.split(/(?<!\\)\|/).slice(1, 3).join(" ");
    for (const m of cols.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) out.add(m[1]);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (process.argv.includes("--write")) {
    const written = writeGenerated(root);
    console.log(written.length ? `wrote ${written.join(", ")}` : "both generated files are current");
  } else if (process.argv.includes("--check")) {
    const stale = staleGenerated(root);
    if (stale.length) {
      console.error(`stale: ${stale.join(", ")}: run npm run config:gen`);
      process.exit(1);
    }
    console.log(`${REFERENCE_FILE} and ${EXAMPLE_FILE} are current`);
  } else {
    console.error("usage: node scripts/env-reference.mjs --write|--check (npm run config:gen)");
    process.exit(2);
  }
}
