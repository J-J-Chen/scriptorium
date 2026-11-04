// scripts/probe-manifest.mjs — pure probe: test/probes.json, the probe
// manifest (phase 5 increment 5.1), against the tree it describes.
//
// The checks: the core manifest and every plugin manifest load with no problem
// (fields, the closed tier and need vocabularies, names), one entry per line;
// every entry resolves to exactly one probe file (a nodeTest entry's args
// exist, a glob matching a file); every probe file has an entry (scripts/probe-*.mjs but the
// libraries, plugins/*/probes/probe-*.{mjs,py}; a scripts/probe-*.py is a
// helper its .mjs runs); no entry is declared lighter than its source shows
// (scripts/probe-run.mjs scanTier) without a tierReason, and no tierReason is
// left excusing nothing (a heavier declaration is fine: one note line); every
// browser entry needs chrome and every native one native, so a machine without
// them skips; the six runner wrappers hold no probe array and exec the runner;
// and every probe a gate names resolves: `probe-<name>` tokens and the names
// after a runner in the gate sections of CLAUDE.md, docs/agents/*.md,
// public/js/CLAUDE.md and CONTRIBUTING.md "Testing", and in package.json's
// scripts (each runner call resolved as its wrapper would, files included).
// A name test/probes.json gives to a plugin not in this tree (`owner`: a
// published tree without the private cswap-accounts plugin, 3.18) is known
// there: a gate naming it, or that plugin's id, passes with a note.
// Run: node scripts/probe-manifest.mjs (tier unit in test/probes.json).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";
import { LIBRARIES, MANIFEST_FILE, TIER_RANK, loadEntries, parseArgs, planRuns, resolveProbeFile, scanTier, select } from "./probe-run.mjs";

process.env.PROBE_QUIET ??= "1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPERS = ["probe-unit.sh", "probe-all.sh", "probe-notif-all.sh", "probe-slack-all.sh", "probe-workspaces-all.sh", "probe-plugins-all.sh"];
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const listed = (items, max = 12) => `${items.slice(0, max).join("; ")}${items.length > max ? `; … ${items.length - max} more` : ""}`;

// ---------- the manifests ----------
const { entries, pluginIds, problems, absent } = await loadEntries(ROOT);
check(`${MANIFEST_FILE} and the plugin manifests load with no problem (fields, tiers, needs, modes, names)`, problems.length === 0, listed(problems));
// The gates may name an absent plugin's probes and id: known, never run here.
const absentOwners = [...new Set([...absent.values()].map((entry) => entry.owner))];
if (absent.size) console.log(`note: ${absent.size} entries belong to plugins not in this tree (${absentOwners.join(", ")}): ${[...absent.keys()].join(" ")}`);
const known = new Map([...entries, ...absent]);
const knownPluginIds = [...pluginIds, ...absentOwners];
const manifestText = read(MANIFEST_FILE);
const coreNames = Object.keys(JSON.parse(manifestText).probes ?? {});
const entryLines = manifestText.split("\n").filter((line) => /^ {4}"[a-z0-9-]+": \{.*\},?$/.test(line));
check(`${MANIFEST_FILE}: one entry per line (a merge touches only its own lines)`,
  entryLines.length === coreNames.length && entryLines.every((line) => JSON.parse(`{${line.replace(/,$/, "")}}`)),
  `${entryLines.length} entry lines for ${coreNames.length} entries`);

// ---------- entries <-> files ----------
const fileOf = new Map();
const unresolved = [];
const badNodeTest = [];
// A nodeTest entry's argument is a file, or a quoted glob (5.5) that matches
// at least one; a probe file among them is that entry's (its tier is checked
// as any probe's).
const isGlob = (arg) => /[*?[{]/.test(arg);
for (const [name, entry] of entries) {
  if (entry.nodeTest) {
    for (const arg of entry.args ?? []) {
      if (arg.startsWith("-")) continue;
      if (isGlob(arg) ? fs.globSync(arg, { cwd: ROOT }).length === 0 : !exists(arg)) badNodeTest.push(`${name}: ${arg}`);
      else if (!isGlob(arg) && /^(?:scripts|plugins\/[^/]+\/probes)\/probe-[^/]+\.mjs$/.test(arg)) fileOf.set(name, arg);
    }
    continue;
  }
  const resolved = resolveProbeFile(ROOT, name, entry);
  if (resolved.error) unresolved.push(resolved.error);
  else fileOf.set(name, resolved.file);
}
check("every entry resolves to exactly one probe file (scripts/ first, else the one plugin's)", unresolved.length === 0, listed(unresolved));
check("a nodeTest entry's file arguments exist, and each glob matches a file", badNodeTest.length === 0, listed(badNodeTest));

const probeFiles = fs.readdirSync(path.join(ROOT, "scripts"))
  .filter((f) => /^probe-.+\.mjs$/.test(f) && !LIBRARIES.includes(f.slice(0, -".mjs".length)))
  .map((f) => `scripts/${f}`);
for (const id of fs.existsSync(path.join(ROOT, "plugins")) ? fs.readdirSync(path.join(ROOT, "plugins")).sort() : []) {
  const dir = `plugins/${id}/probes`;
  if (!exists(dir)) continue;
  for (const f of fs.readdirSync(path.join(ROOT, dir))) if (/^probe-.+\.(?:mjs|py)$/.test(f)) probeFiles.push(`${dir}/${f}`);
}
const covered = new Set(fileOf.values());
const uncovered = probeFiles.filter((f) => !covered.has(f));
check(`every probe file has an entry (${probeFiles.length} files: scripts/probe-*.mjs but the libraries, plugins/*/probes/probe-*.{mjs,py})`,
  uncovered.length === 0, `no entry runs ${listed(uncovered)} — add one to ${MANIFEST_FILE} (or its plugin manifest)`);
const libraryGone = LIBRARIES.filter((lib) => !exists(`scripts/${lib}.mjs`));
check("every library the runner skips is a scripts/ file", libraryGone.length === 0, libraryGone.join(" "));
const otherFiles = fs.readdirSync(path.join(ROOT, "scripts")).filter((f) => /^probe-/.test(f) && !f.endsWith(".mjs"));
const strayOthers = otherFiles.filter((f) => {
  if (WRAPPERS.includes(f) || f === "probe-path.sh") return false;
  if (!f.endsWith(".py")) return true;
  return ![...covered].some((file) => file.startsWith("scripts/") && read(file).includes(f));
});
check("scripts/probe-* beside the .mjs probes: the six wrappers, probe-path.sh, and .py helpers a probe runs",
  strayOthers.length === 0, `${strayOthers.join(" ")} (a probe, a wrapper or a helper no probe names?)`);

// ---------- tiers against the source ----------
const lighter = [];
const staleReasons = [];
const heavier = [];
for (const [name, file] of fileOf) {
  const entry = entries.get(name);
  const scan = scanTier(read(file), { name, args: entry.args ?? [] });
  const declared = TIER_RANK[entry.tier];
  const shown = TIER_RANK[scan.tier];
  if (declared < shown && !entry.tierReason) lighter.push(`${name} is ${entry.tier} but its source ${scan.why} (${scan.tier}): declare ${scan.tier}, or a tierReason`);
  if (declared >= shown && entry.tierReason) staleReasons.push(`${name} (${entry.tier}; the scan finds ${scan.tier})`);
  if (declared > shown) heavier.push(name);
}
check("no entry is declared lighter than its source shows without a tierReason", lighter.length === 0, listed(lighter));
check("no tierReason is left excusing nothing (the scan agrees with the tier)", staleReasons.length === 0, listed(staleReasons));
if (heavier.length) console.log(`note: ${heavier.length} entries declared heavier than the scan finds (allowed; the scan is a floor): ${heavier.join(" ")}`);
const needless = [...entries].filter(([, e]) => (e.tier === "browser" && !e.needs?.includes("chrome")) || (e.tier === "native" && !e.needs?.includes("native"))).map(([n]) => n);
check("every browser entry needs chrome and every native one native (a machine without them skips)", needless.length === 0, needless.join(" "));

// ---------- the wrappers ----------
const wrapperArgv = new Map();
for (const wrapper of WRAPPERS) {
  const src = read(`scripts/${wrapper}`);
  const exec = src.match(/^exec node scripts\/probe-run\.mjs (.*) "\$@"$/m);
  const argv = exec ? exec[1].split(/\s+/).map((t) => t.replace(/^"\$\{\w+:-([^}]*)\}"$/, "$1").replace(/^"(.*)"$/, "$1")) : null;
  if (argv) wrapperArgv.set(wrapper, argv);
  check(`${wrapper} holds no probe array and execs scripts/probe-run.mjs with its selection`,
    Boolean(argv) && !/^\s*(?:declare\s+-a\s+|local\s+)?[A-Za-z_]+=\(/m.test(src) && argv.includes("--as"), src.split("\n").filter((l) => /\S/.test(l) && !l.startsWith("#")).join(" | "));
}

// ---------- every probe a gate names ----------
// Problems with one command line: its runner calls resolve as the wrapper (or
// the runner) would, run-probe.sh names a probe, every probe-<name> token is
// an entry, a probe file, a library or an existing script.
function commandProblems(text) {
  const out = [];
  const words = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i += 1) {
    const base = words[i].replace(/^.*\//, "");
    let prefix = null;
    if (wrapperArgv.has(base)) prefix = wrapperArgv.get(base);
    else if (base === "probe-run.mjs") prefix = [];
    if (!prefix) continue;
    const args = [];
    // A wrapper passes its arguments on, so options count as well as names.
    for (let j = i + 1; j < words.length && /^(?:--?)?[a-z0-9][a-z0-9,-]*$/.test(words[j]); j += 1) args.push(words[j]);
    // A bare scripts/probe-run.mjs is the file, not a call (a bare wrapper runs its selection).
    if (base === "probe-run.mjs" && !args.length) continue;
    try {
      const opts = parseArgs([...prefix, ...args], {});
      const { selected, errors } = select(known, knownPluginIds, opts);
      out.push(...errors.map((e) => `${base} ${args.join(" ")}: ${e}`));
      const present = selected.filter((s) => !absent.has(s.name));
      if (!errors.length) out.push(...planRuns(ROOT, present, opts).errors.map((e) => `${base} ${args.join(" ")}: ${e}`));
    } catch (error) {
      out.push(`${base} ${args.join(" ")}: ${error.message}`);
    }
  }
  // probe-task-{store,adapters} names two probes; each must resolve.
  const expanded = text.replace(/probe-([a-z0-9-]*)\{([a-z0-9,-]+)\}([\w.]*)/g, (_, head, alts, tail) => alts.split(",").map((alt) => `probe-${head}${alt}${tail}`).join(" "));
  for (const match of expanded.matchAll(/(?<![\w-])probe-([a-z0-9][a-z0-9-]*[a-z0-9])(\.(?:mjs|sh|py))?(?=([^\s`|),;]*))/g)) {
    const [token, name, ext = "", rest] = match;
    if (rest.startsWith("*") || rest.startsWith("-*")) continue; // a glob such as probe-terminal-*
    const at = match.index;
    const dir = (expanded.slice(Math.max(0, at - 60), at).match(/(?:^|[\s`(])((?:[\w.-]+\/)*)$/) ?? ["", ""])[1];
    if (ext === ".sh") {
      if (!exists(`scripts/${token}`)) out.push(`${token}: no scripts/${token}`);
    } else if (ext === ".py") {
      if (!exists(`${dir || "scripts/"}${token}`) && !probeFiles.includes(`${dir}${token}`)) out.push(`${token}: no such helper`);
    } else if (ext === ".mjs" && dir && !/^(?:scripts|plugins\/[\w-]+\/probes)\/$/.test(dir)) {
      // A helper outside the probe dirs, named by its path (test/helpers/probe-server.mjs, 5.5).
      if (!exists(`${dir}${token}`)) out.push(`${dir}${token}: no such file`);
    } else if (LIBRARIES.includes(`probe-${name}`)) {
      if (!exists(`scripts/probe-${name}.mjs`)) out.push(`${token}: no scripts/probe-${name}.mjs`);
    } else if (!known.has(name) && !covered.has(`scripts/probe-${name}.mjs`)) {
      out.push(`${token}: no ${MANIFEST_FILE} entry ${name}`);
    }
  }
  return out;
}

// The lines of every section whose heading matches, its subsections included.
function gateLines(rel, headingRe) {
  const out = [];
  let level = 0; // the matched heading's, 0 outside
  let fence = false;
  read(rel).split("\n").forEach((line, i) => {
    if (/^\s*```/.test(line)) fence = !fence;
    const heading = fence ? null : line.match(/^(#{1,6}) /);
    if (heading && (!level || heading[1].length <= level)) level = headingRe.test(line) ? heading[1].length : 0;
    if (level) out.push({ where: `${rel}:${i + 1}`, line });
  });
  return out;
}
const docs = ["CLAUDE.md", "public/js/CLAUDE.md", ...fs.readdirSync(path.join(ROOT, "docs/agents")).filter((f) => f.endsWith(".md")).sort().map((f) => `docs/agents/${f}`)];
const docProblems = [];
let gateLineCount = 0;
for (const rel of docs) {
  for (const { where, line } of gateLines(rel, /gate/i)) {
    gateLineCount += 1;
    // Runner calls live in code spans; bare tokens anywhere on the line.
    const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const found = new Set();
    for (const text of [...spans, line.replace(/`[^`]*`/g, " ")]) for (const problem of commandProblems(text)) found.add(problem);
    // A tier named first in the note after a probe, `probe-x` (pure; unit tier: …), is its entry's.
    for (const [, name, tier] of line.matchAll(/probe-([a-z0-9][a-z0-9-]*[a-z0-9])`? \((?:pure[;,] )?(unit|integration|terminal|browser|native|manual)\b/g)) {
      if (known.has(name) && known.get(name).tier !== tier) found.add(`probe-${name} is noted ${tier}, but its entry is ${known.get(name).tier}`);
    }
    for (const problem of found) docProblems.push(`${where} ${problem}`);
  }
}
if (exists("CONTRIBUTING.md")) {
  for (const { where, line } of gateLines("CONTRIBUTING.md", /^#+ Testing\b/)) {
    for (const text of [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1])) for (const problem of commandProblems(text)) docProblems.push(`${where} ${problem}`);
  }
}
check(`every probe the gate sections name resolves (${gateLineCount} lines in ${docs.length} docs, plus CONTRIBUTING.md "Testing")`, docProblems.length === 0, listed(docProblems));
const pkgProblems = [];
for (const [script, command] of Object.entries(JSON.parse(read("package.json")).scripts ?? {})) {
  for (const part of command.split(/\s*(?:&&|\|\||;)\s*/)) for (const problem of commandProblems(part)) pkgProblems.push(`${script}: ${problem}`);
}
check("every probe a package.json script names resolves (its runner calls as the wrapper would, run-probe.sh names, node scripts/probe-*.mjs)", pkgProblems.length === 0, listed(pkgProblems));

// The checker itself: a few calls that must fail.
const negatives = ["bash scripts/probe-unit.sh no-such-probe", "bash scripts/probe-notif-all.sh no-such", "bash scripts/run-probe.sh probe-no-such", "node scripts/probe-no-such.mjs", "scripts/probe-no-such.sh", "scripts/probe-all.sh --frob", "probe-task-{store,no-such}", "node scripts/probe-run.mjs --suite moon", "test/helpers/probe-no-such.mjs"]
  .filter((text) => !commandProblems(text).length);
const positives = ["bash scripts/probe-unit.sh deframer state-files", "scripts/probe-notif-all.sh reconnect dedupe", "MODES=ptyhost scripts/probe-all.sh geometry", "scripts/probe-terminal-*.mjs", "probe-task-{store,adapters}", "probe-lib.mjs", "test/helpers/probe-server.mjs", "node scripts/probe-run.mjs --tier unit,integration --list", "`scripts/probe-run.mjs` <name>"]
  .filter((text) => commandProblems(text).length);
check("the gate checker rejects unknown probes, runners' unknown names and options, and passes real ones and globs",
  negatives.length === 0 && positives.length === 0, `accepted: ${negatives.join(" | ")}; rejected: ${positives.map((t) => `${t} (${commandProblems(t).join(", ")})`).join(" | ")}`);

finish("probe-manifest");
