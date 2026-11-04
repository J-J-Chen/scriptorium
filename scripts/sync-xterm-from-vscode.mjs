#!/usr/bin/env node
// Re-pin @xterm/* to a VS Code stable release (phase 5 increment 5.24).
// Manual, and it needs the network:
//
//   node scripts/sync-xterm-from-vscode.mjs <vscode tag> [--dry-run]
//
// It reads VS Code's package.json at that tag and takes each @xterm/* package
// package.json declares at the version VS Code names, its ^ dropped (we pin
// exactly). Each @xterm package keeps its own beta counter (VS Code 1.139.1:
// xterm .304 and headless .303 are one xterm.js commit), so builds are matched
// by the registry's gitHead, never by number: a package VS Code does not ship
// (@xterm/addon-fit) takes its version built from @xterm/xterm's commit, and
// @xterm/headless must come from that commit too (the server mirror parses
// exactly like the FE). Either missing stops it with nothing written. Then it
// rewrites package.json's pins and test/fixtures/xterm-vscode-stable.json and
// prints what comes next; --dry-run prints the plan and writes nothing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = "test/fixtures/xterm-vscode-stable.json";
const TAG = /^\d+\.\d+\.\d+$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

function usage(message) {
  if (message) process.stderr.write(`sync-xterm-from-vscode: ${message}\n`);
  process.stderr.write("usage: node scripts/sync-xterm-from-vscode.mjs <vscode tag, e.g. 1.139.1> [--dry-run]\n");
  process.exit(2);
}
function stop(message) {
  process.stderr.write(`sync-xterm-from-vscode: ${message}; nothing written\n`);
  process.exit(1);
}
async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) stop(`${url} answered ${response.status}`);
  return response.json();
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((arg) => arg !== "--dry-run");
if (positional.length !== 1 || !TAG.test(positional[0])) usage(positional.length ? `not a release tag: ${positional[0]}` : "");
const tag = positional[0];

const vscode = await getJson(`https://raw.githubusercontent.com/microsoft/vscode/${tag}/package.json`);
const vscodeDeps = { ...vscode.devDependencies, ...vscode.dependencies };

const pkgPath = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const ours = Object.keys(pkg.dependencies ?? {}).filter((name) => name.startsWith("@xterm/")).sort();
if (!ours.includes("@xterm/xterm")) stop("package.json does not declare @xterm/xterm");
if (!vscodeDeps["@xterm/xterm"]) stop(`VS Code ${tag}'s package.json has no @xterm/xterm`);

const exactOf = (name, spec) => {
  const version = String(spec).replace(/^[\^~]/, "");
  if (!EXACT.test(version)) stop(`VS Code ${tag} names ${name} "${spec}", not a version to pin`);
  return version;
};
// Each package's registry document: version -> {gitHead, ...}.
const registry = new Map();
const versionsOf = async (name) => {
  if (!registry.has(name)) registry.set(name, (await getJson(`https://registry.npmjs.org/${name.replace("/", "%2f")}`)).versions ?? {});
  return registry.get(name);
};
const commitOf = async (name, version) => (await versionsOf(name))[version]?.gitHead ?? null;

const pins = {};
const notes = {};
for (const name of ours) if (vscodeDeps[name]) pins[name] = exactOf(name, vscodeDeps[name]);
const commit = await commitOf("@xterm/xterm", pins["@xterm/xterm"]);
if (!commit) stop(`npm has no gitHead for @xterm/xterm@${pins["@xterm/xterm"]}`);
for (const name of ours.filter((n) => !pins[n])) {
  const built = Object.entries(await versionsOf(name)).filter(([, meta]) => meta.gitHead === commit).map(([version]) => version);
  if (built.length !== 1) {
    stop(`VS Code ${tag} does not ship ${name}, and npm has ${built.length ? built.join(", ") : "no version"} built from xterm's commit ${commit.slice(0, 7)}; pick its version by hand`);
  }
  pins[name] = built[0];
  notes[name] = `not in VS Code: built from xterm's commit`;
}
if (pins["@xterm/headless"]) {
  const mirror = await commitOf("@xterm/headless", pins["@xterm/headless"]);
  if (mirror !== commit) {
    stop(`VS Code ${tag}'s @xterm/headless ${pins["@xterm/headless"]} is commit ${String(mirror).slice(0, 7)}, its @xterm/xterm ${pins["@xterm/xterm"]} is ${commit.slice(0, 7)}: `
      + "the server mirror must parse exactly like the FE, so pick a tag where they agree");
  }
}

for (const name of ours) {
  const from = pkg.dependencies[name];
  const at = (await commitOf(name, pins[name]))?.slice(0, 7) ?? "?";
  process.stdout.write(`${name}: ${from} -> ${pins[name]} [${at}]${from === pins[name] ? " (unchanged)" : ""}${notes[name] ? ` (${notes[name]})` : ""}\n`);
}
if (dryRun) {
  process.stdout.write("--dry-run: nothing written\n");
  process.exit(0);
}

for (const name of ours) pkg.dependencies[name] = pins[name];
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
const sorted = Object.fromEntries(Object.entries(pins).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(path.join(ROOT, FIXTURE), `${JSON.stringify({ vscode: tag, pins: sorted }, null, 2)}\n`);
process.stdout.write(`wrote package.json and ${FIXTURE} (VS Code ${tag}). Next, in this worktree (never npm through the
node_modules link: docs/agents/foundation.md "Dependencies and Node"):
  1. unlink node_modules; npm install --package-lock-only --no-audit --no-fund; then npm ci, so the gates
     below load the new xterm (a relinked tree would still be the live install's)
  2. scripts/run-probe.sh probe-xterm-pins
  3. terminal-backend.md's @xterm/* row (both host modes, both smoke variants, the emoji/spinner compare)
  4. remove that install (rm -rf node_modules, a real dir now) and restore the link
     (ln -s "<root checkout>/node_modules" node_modules); rl ship stages the live install
`);
