// Probe for the probe harness's own rules (phase 5 increment 5.2), unit tier:
// every probe (scripts/probe-*.mjs other than probe-lib, and
// plugins/*/probes/probe-*.mjs) goes through probe-lib for what the CLAUDE.md
// hard rules need, so no copy can drift from them:
//   - Chrome: no `puppeteer.launch(` and no `executablePath:` option; launchBrowser
//     puts the profile under a probe dir, so the sweeps end it. The literal
//     Chrome path stays legal (a ps fixture line in probe-leak-monitor).
//   - servers: no `spawn(` of server.js; spawnProbeServer/bootProbeServer put the
//     dir in its argv and track it. A `node -e <code> …/server.js` fixture (a
//     process merely named server.js) and spawnSync's `--import-check` are not
//     server boots.
//   - ports: no local `function freePort`; probe-lib exports it.
//   - temp dirs: no `mkdtempSync(` with an `rv-` prefix; tmpDir(kind) names the
//     dir with the run id and removes it at exit. A literal `/tmp/rv-` root is
//     legal: a probe keeps its unix sockets short there, outside os.tmpdir()
//     where tmpDir works (its `rv-` name still marks it probe residue for
//     leak-monitor's Clean up).
// A hit on a comment line does not count. Each rule is also run against
// fixture snippets first, both ways, so a rule that stopped matching fails here.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF = path.basename(fileURLToPath(import.meta.url));

// The text from `at` through the parenthesis that closes the call opened at
// the first "(" after it (strings are not parsed: a stray paren in a literal
// only shortens or lengthens the span).
function callSpan(code, at) {
  let depth = 0;
  for (let i = code.indexOf("(", at); i >= 0 && i < code.length; i += 1) {
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")" && --depth === 0) return code.slice(at, i + 1);
  }
  return code.slice(at, at + 400);
}

const RULES = [
  { name: "puppeteer.launch( (use probe-lib's launchBrowser)", match: (code) => [...code.matchAll(/\bpuppeteer\.launch\(/g)].map((m) => m.index) },
  { name: "an executablePath: option (launchBrowser resolves Chrome)", match: (code) => [...code.matchAll(/\bexecutablePath\s*:/g)].map((m) => m.index) },
  {
    name: "a spawn( of server.js (use spawnProbeServer or bootProbeServer)",
    match: (code) =>
      [...code.matchAll(/\bspawn\(/g)]
        .filter((m) => {
          const args = callSpan(code, m.index).split("]")[0];
          return /["'`][^"'`]*\bserver\.js["'`]/.test(args) && !/["'`]-e["'`]/.test(args);
        })
        .map((m) => m.index),
  },
  { name: "a local function freePort (import probe-lib's)", match: (code) => [...code.matchAll(/\bfunction\s+freePort\s*\(/g)].map((m) => m.index) },
  {
    name: 'a mkdtempSync( with an "rv-" prefix (use tmpDir)',
    match: (code) => [...code.matchAll(/\bmkdtempSync\(/g)].filter((m) => /["'`](?!\/tmp\/)(?:[^"'`]*\/)?rv-/.test(callSpan(code, m.index))).map((m) => m.index),
  },
];

// Every rule hit in `code` off a comment line: [{ rule, line }].
export function lintProbeSource(code) {
  const lineOf = (index) => code.slice(0, index).split("\n").length;
  const lines = code.split("\n");
  const hits = [];
  for (const rule of RULES) {
    for (const index of rule.match(code)) {
      const line = lineOf(index);
      if (/^\s*(?:\/\/|\*|\/\*)/.test(lines[line - 1])) continue;
      hits.push({ rule: rule.name, line });
    }
  }
  return hits;
}

// ---- The rules against fixture snippets -------------------------------------
const FLAGGED = [
  ["puppeteer.launch", 'browser = await puppeteer.launch({ headless: true });'],
  ["executablePath", "const opts = { executablePath: CHROME, headless: true };"],
  ["spawn of server.js", 'const child = spawn(process.execPath, ["server.js", `--rv-probe-dir=${dir}`], { env });'],
  ["spawn of a joined server.js", 'spawn(process.execPath, [path.join(ROOT_DIR, "server.js")], { cwd: ROOT_DIR });'],
  ["a local freePort", "function freePort() {\n  return 0;\n}"],
  ["mkdtemp rv-", 'const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-case-"));'],
  ["mkdtemp rv- over two lines", "const dir = fsSync.mkdtempSync(\n  path.join(os.tmpdir(), `rv-${name}-`),\n);"],
];
const LEGAL = [
  ["the literal Chrome path (a ps fixture)", 'const line = "123 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer";'],
  ["spawnSync --import-check", 'spawnSync(process.execPath, [path.join(ROOT_DIR, "server.js"), "--import-check"]);'],
  ["a node -e fixture named server.js", 'spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", path.join(root, "holder", "server.js")]);'],
  ["mkdtemp under a probe dir", 'const dir = fs.mkdtempSync(path.join(root, "case-"));'],
  ["mkdtemp of a short /tmp/rv- socket root", 'const root = fs.mkdtempSync("/tmp/rv-agent-launch-");'],
  ["a comment line", "// browser = await puppeteer.launch({ executablePath: CHROME });"],
  ["the import", 'import { freePort, launchBrowser, tmpDir } from "./probe-lib.mjs";'],
];
for (const [name, code] of FLAGGED) check(`rule: flags ${name}`, lintProbeSource(code).length > 0, JSON.stringify(lintProbeSource(code)));
for (const [name, code] of LEGAL) check(`rule: allows ${name}`, lintProbeSource(code).length === 0, JSON.stringify(lintProbeSource(code)));

// ---- Every probe ---------------------------------------------------------------
const probeFiles = [
  ...fs.readdirSync(path.join(ROOT, "scripts")).filter((name) => /^probe-.+\.mjs$/.test(name) && name !== "probe-lib.mjs" && name !== SELF).map((name) => path.join("scripts", name)),
  ...fs
    .readdirSync(path.join(ROOT, "plugins"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const dir = path.join("plugins", entry.name, "probes");
      try {
        return fs.readdirSync(path.join(ROOT, dir)).filter((name) => /^probe-.+\.mjs$/.test(name)).map((name) => path.join(dir, name));
      } catch {
        return [];
      }
    }),
].sort();
check("found the probes to lint", probeFiles.length > 100, String(probeFiles.length));
const offenders = probeFiles.flatMap((file) => lintProbeSource(fs.readFileSync(path.join(ROOT, file), "utf8")).map((hit) => `${file}:${hit.line} ${hit.rule}`));
check("no probe launches Chrome, boots server.js, copies freePort or mkdtemps an rv- dir by hand", offenders.length === 0, offenders.join("\n"));

finish("probe-harness-lint");
