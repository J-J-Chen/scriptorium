#!/usr/bin/env node
// Faithful-move invariant — a REFACTOR-ONLY tool, no longer a gate.
//
// A modularization step is meant to be a pure code-move: every top-level
// function from the baseline app.js must still exist somewhere in the module
// tree with an UNCHANGED body. This tool proves exactly that.
//
// It FAILS BY DESIGN against today's tree: the report-viewer removal
// (2026-06-24) deleted whole families of baseline functions and later feature
// work edited others, so vs. `faithful-baseline` you get ~89 missing / ~86
// changed. That is correct output, not a regression — which is why this is no
// longer wired into an npm gate (the FE gate is `npm run gate:fe`). Reach for
// it when you start a NEW pure-code-move refactor: tag the pre-move commit,
// pass it with --baseline, and keep it green for the duration of that refactor.
//
//   1. Parse the BASELINE app.js (a fixed git ref) with acorn; collect every
//      top-level function (declarations + const/let arrow/function expressions)
//      as name -> normalized-body.
//   2. Parse the CURRENT tree (public/app.js + public/js/**.js) the same way,
//      unioning across files.
//   3. Assert every baseline function is present with a byte-faithful body
//      (whitespace-normalized, so reindentation is allowed but no token may
//      change). Flag: missing, changed, and duplicated (defined in 2+ places).
//
// Functions I intentionally edit (cycle-breaking in Phase 4) go in ALLOWLIST
// with a reason — each is then exempt and listed in the report so the
// exemptions stay visible.
//
// Usage: node scripts/verify-appjs-faithful.mjs [--baseline <gitref:path>]
//        FAITHFUL_BASELINE=<gitref:path> node scripts/verify-appjs-faithful.mjs
// Default baseline = the `faithful-baseline` annotated tag (e700764, the last
// 9589-line app.js monolith). A tag, not a branch: the original default pointed
// at wt/workspaces, which was deleted after its merge and left this tool dead.
// Exit 0 = faithful; 1 = a baseline function is missing/changed/duplicated.
//
// Two more checks (phase 4 increment 4.15) prove a server move faithful. One
// run does every check its flags ask for, prints one report per check, and
// exits 1 when any of them fails. The function check above runs when neither
// --wrap nor --routes is given, or next to them with --factories/--functions.
//
//   --wrap <fn>   A whole-file wrap: OLD is --baseline <gitref>:<path>, NEW is
//                 --source <path>. Both are tokenized with acorn (comments are
//                 not tokens, so no re-indent is needed). NEW must hold exactly
//                 one top-level `export function <fn>() {` (it may start
//                 anywhere: the imports stay above it, and the report counts
//                 what does) with a non-empty body, whose matching `}` is the
//                 file's last token. Those seven tokens are dropped and the
//                 rest must equal OLD token for token: by type + source text
//                 for numbers, regexps and template chunks (`10n` is not `10`,
//                 String.raw sees `\x41`), by type + value for the rest. A
//                 relative string the move rewrote (`./config.js` ->
//                 `./core/config.js`) also matches when both resolve, each
//                 from its own file's directory, to the same path; the report
//                 counts those. A failure names the first differing token at
//                 line:column in both files, with context.
//   --routes      Pairs route registrations across the OLD and NEW trees and
//                 compares each handler's source (every argument after the
//                 path) whitespace-normalized, like a function body. A
//                 registration is any `<x>.get|post|put|patch|delete|all|
//                 options|head|postJson|use(...)` call with at least one
//                 handler (postJson is POST, use is USE), in three classes,
//                 each counted in the report:
//                   literal path      `("/literal", h…)`, keyed "METHOD path";
//                   non-literal path  `(mount, h…)`: a name, a template with
//                                     expressions, a member, regexp or array,
//                                     keyed "METHOD <its normalized source>"
//                                     ("USE mount", "POST `${base}/dismiss`");
//                   path-less use     `use(h)` or `use(fn(), …)`, keyed "USE
//                                     (no path) <all its arguments>", so a
//                                     changed one is MISSING + ADDED.
//                 A literal that is not a "/" path registers nothing. Another
//                 object's get/post with a non-literal first argument (an API
//                 client's `api.get(method, …)`) is collected too: comparing
//                 it is harmless, and nothing guesses which object is a router.
//                 Registration ORDER: paired registrations that shared a file
//                 in the OLD tree and share one in the NEW tree keep their
//                 relative order, or fail as REORDERED (Express dispatches in
//                 it; two identically keyed layers that swap are caught here).
//                 Order across files is probe-route-table's snapshot's.
//                 OLD: --baseline <gitref>[:<path>[,<path>...]] (files or
//                 directories at the ref, *.js); a bare ref, or no --baseline
//                 (HEAD), means the server source: scripts/source-globs.mjs
//                 SERVER_GLOBS minus cloudflare/. NEW: --source/--tree (files
//                 or directories, and no FE default), or those globs in the
//                 working tree when neither is given.
//                 --table <snapshot.json> (scripts/probe-route-table.mjs's
//                 shape: routes[] of {method, path}, middleware[] of {kind,
//                 path}) gives a router-relative literal its full path when
//                 exactly one row of that method ends with it.
//                 CHANGED, MISSING (old only), ADDED (new only) and REORDERED fail;
//                 reindent-only passes. A key registered twice in one tree is
//                 listed as DUPLICATE and paired by identical handler first,
//                 then in source order. No allowlist.
//
// Phase 4 runs them on every server move: 4.16a2 (server.js ->
// src/server/main.js) proves its wrap with `--wrap main --routes`, 4.16a3
// (ptyhost.js -> src/server/terminals/ptyhost/daemon.js) with `--wrap main`,
// and 4.18's area extractions use `--routes --factories`. For example:
//   node scripts/verify-appjs-faithful.mjs --wrap main --routes \
//     --baseline main:server.js --source src/server/main.js
//   node scripts/verify-appjs-faithful.mjs --routes --baseline main \
//     --table scripts/fixtures/route-table.json
// The tool reads the checkout it is run from (process.cwd()).

import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse, tokenizer } from "acorn";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = process.cwd();
const argv = process.argv.slice(2);
const baselineIdx = argv.indexOf("--baseline");
const BASELINE_ARG = (baselineIdx >= 0 && argv[baselineIdx + 1]) || null;
const BASELINE_REF =
  BASELINE_ARG ||
  process.env.FAITHFUL_BASELINE ||
  "faithful-baseline:public/app.js";

// --source / --tree override the hardcoded FE paths in currentFiles() so this
// tool can verify a server.js -> module extraction, not just app.js. --factories
// makes it descend ONE level into every top-level `export function create*(){}`
// (the DI-factory shape) and collect the nested bodies, so a body faithfully
// moved INTO a factory still matches its top-level baseline twin.
function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}
const SOURCE_ARG = argValue("--source"); // default: public/app.js
const TREE_ARG = argValue("--tree"); // default: public/js ; comma-separated files or dirs
const FACTORIES_GLOB = argValue("--factories"); // default: none
const WRAP_FN = argValue("--wrap");
const WRAP = argv.includes("--wrap");
const ROUTES = argv.includes("--routes");
const TABLE_ARG = argValue("--table");
const FUNCTIONS = argv.includes("--functions") || FACTORIES_GLOB !== null || (!WRAP && !ROUTES);
const GIT_BUFFER = 512 * 1024 * 1024;

function globListToRegExp(spec) {
  if (!spec) return null;
  const parts = spec
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean)
    .map((g) => "^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
  return parts.length ? new RegExp(parts.join("|")) : null;
}
const FACTORY_RE = globListToRegExp(FACTORIES_GLOB);

// name -> reason. Exempt from the changed/missing check (still reported).
const ALLOWLIST = {
  // "openWorkspace": "Phase 4 cycle-break: replaced direct loadTerminals call with bus emit",
  // The Slack Messages split (2026-09 refactor; docs/agents/refactor-history.md;
  // the "inc N" reasons below are its steps): open-lifecycle lets moved to
  // slack-messages-state.js; these four writers now call the exported setters
  // (an ESM import binding is read-only).
  "clearSlackIdentityRuntime": "inc 3/4: setter for open-lifecycle lets; inc 4 replaces the read-sync/directory/wake let resets with resetSlackReadSync/resetSlackDirectory/resetSlackWakeRuntime; inc 5 replaces filePreviewDimensionCache.clear() with resetSlackAttachments(); inc 6 replaces searchOverlayEl.hidden=true with resetSlackMessagesSearch(); inc 7 replaces the timeline/activity/metadata-loader resets with resetSlackTimelineRuntime/resetSlackActivityRefresh/resetSlackMetadataLoaders",
  "initializeSlackMessages": "inc 3: slackMessagesOpeningMetadataReady write -> setSlackMessagesOpeningMetadataReady()",
  "openSlackMessages": "inc 3: ++slackMessagesOpenGeneration -> bumpSlackMessagesOpenGeneration()",
  "closeSlackMessages": "inc 3: slackMessagesOpenGeneration += 1 -> bumpSlackMessagesOpenGeneration(); inc 7: the activity timer/accumulator reset -> resetSlackActivityRefresh()",
  // Then the wake-dialog / channel-level / thread-follow listener blocks moved
  // into initSlackWakeDialog/initSlackChannelLevels/initSlackThreadFollow,
  // which initSlackMessages now calls.
  "initSlackMessages": "inc 4: wake/levels/follow listener blocks moved into init*() calls; inc 5: lightbox listeners moved into initSlackAttachments(); inc 6: search listeners moved into initSlackMessagesSearch(); inc 7: slack:activity-changed listener moved into initSlackMessagesActivity()",
};

const W = (s) => process.stdout.write(s + "\n");

function normalizeBody(src) {
  // Collapse all whitespace runs to a single space. Tolerates reindentation
  // from moving a function across files; preserves every token boundary, so a
  // real logic edit (a+b -> a-b, a renamed call, a dropped line) still differs.
  return src.replace(/\s+/g, " ").trim();
}

// Extract top-level named functions from JS source -> Map(name -> {raw, norm}).
function extractFns(code, sourceType, label, factoryRe = null) {
  let ast;
  try {
    ast = parse(code, { ecmaVersion: "latest", sourceType, allowReturnOutsideFunction: false });
  } catch (e) {
    if (sourceType === "module") return extractFns(code, "script", label, factoryRe); // pre-flip app.js
    throw new Error(`parse failed for ${label}: ${e.message}`);
  }
  const fns = new Map();
  const dups = new Set();
  const add = (name, node) => {
    if (!name) return;
    const raw = code.slice(node.start, node.end);
    const entry = { raw, norm: normalizeBody(raw) };
    if (fns.has(name)) dups.add(name);
    fns.set(name, entry);
  };
  const handleVarDecl = (d) => {
    for (const decl of d.declarations) {
      if (decl.init && (decl.init.type === "ArrowFunctionExpression" || decl.init.type === "FunctionExpression")) {
        add(decl.id.name, decl.init);
      }
    }
  };
  // Descend ONE level into a DI-factory body: collect its nested function decls
  // and const arrow/function bindings through the same add/handleVarDecl helpers,
  // so a body moved from top-level into `create*(){ ... }` still matches. A
  // nested name colliding with a top-level one lands in `dups` and fails loudly.
  const descendFactory = (fnNode) => {
    const body = fnNode.body && fnNode.body.body ? fnNode.body.body : [];
    for (const stmt of body) {
      if (stmt.type === "FunctionDeclaration") add(stmt.id?.name, stmt);
      else if (stmt.type === "VariableDeclaration") handleVarDecl(stmt);
    }
  };
  for (const node of ast.body) {
    if (node.type === "FunctionDeclaration") add(node.id?.name, node);
    else if (node.type === "VariableDeclaration") handleVarDecl(node);
    else if (node.type === "ExportNamedDeclaration" && node.declaration) {
      const d = node.declaration;
      if (d.type === "FunctionDeclaration") {
        add(d.id?.name, d);
        if (factoryRe && d.id?.name && factoryRe.test(d.id.name)) descendFactory(d);
      } else if (d.type === "VariableDeclaration") handleVarDecl(d);
    }
  }
  return { fns, dups };
}

// The current tree's files (absolute). The function check falls back to the
// FE paths; --routes passes defaults:false and reads only what was named.
function currentFiles({ defaults = true } = {}) {
  const files = [];
  const seen = new Set();
  const push = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    files.push(p);
  };
  const addEntry = (entry) => {
    const p = path.isAbsolute(entry) ? entry : path.join(ROOT, entry);
    if (!fs.existsSync(p)) return;
    if (fs.statSync(p).isDirectory()) {
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const q = path.join(d, e.name);
          if (e.isDirectory()) walk(q);
          else if (e.name.endsWith(".js")) push(q);
        }
      };
      walk(p);
    } else {
      push(p);
    }
  };
  const sourceEntry = SOURCE_ARG || (defaults ? "public/app.js" : null);
  if (sourceEntry) addEntry(sourceEntry);
  const treeEntries = (TREE_ARG || (defaults ? "public/js" : ""))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const t of treeEntries) addEntry(t);
  return files;
}

// --- the function check (the default) ---

function readFunctionBaseline() {
  let baselineSrc;
  try {
    baselineSrc = execSync(`git show ${BASELINE_REF}`, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  } catch (e) {
    console.error(`FAIL: cannot read baseline ${BASELINE_REF}: ${e.message}`);
    console.error(
      `  The ref is gone or was never fetched. Pass an existing one:\n` +
        `    node scripts/verify-appjs-faithful.mjs --baseline <gitref>:public/app.js\n` +
        `  The shipped default is the annotated tag 'faithful-baseline' (e700764);\n` +
        `  recreate it with: git tag -a faithful-baseline e700764 -m "pre-modularization public/app.js monolith baseline"`
    );
    process.exit(1);
  }
  return extractFns(baselineSrc, "module", BASELINE_REF, FACTORY_RE).fns;
}

function collectCurrentFns() {
  const current = new Map(); // name -> {raw, norm, file}
  const crossFileDups = new Set();
  const intraFileDups = new Set();
  for (const file of currentFiles()) {
    const code = fs.readFileSync(file, "utf8");
    const { fns, dups } = extractFns(code, "module", file, FACTORY_RE);
    for (const d of dups) intraFileDups.add(d);
    for (const [name, entry] of fns) {
      if (current.has(name)) crossFileDups.add(name);
      current.set(name, { ...entry, file: path.relative(ROOT, file) });
    }
  }
  return { current, dupNames: new Set([...crossFileDups, ...intraFileDups]) };
}

function compareFns(baseline, current) {
  const result = { missing: [], changed: [], rawIdentical: 0, normTolerated: 0, allowApplied: [] };
  for (const [name, base] of baseline) {
    if (ALLOWLIST[name]) { result.allowApplied.push(name); continue; }
    const cur = current.get(name);
    if (!cur) { result.missing.push(name); continue; }
    if (cur.raw === base.raw) { result.rawIdentical++; continue; }
    if (cur.norm === base.norm) { result.normTolerated++; continue; } // reindent-only, OK
    result.changed.push({ name, file: cur.file });
  }
  return result;
}

function reportFns(baseline, current, result, dups) {
  const { missing, changed, rawIdentical, normTolerated, allowApplied } = result;
  W("");
  W(`Faithful-move check  (baseline: ${BASELINE_REF})`);
  W(`  baseline functions : ${baseline.size}`);
  W(`  current functions  : ${current.size}  (across ${currentFiles().length} file(s))`);
  W(`  byte-identical     : ${rawIdentical}`);
  W(`  reindent-only (ok) : ${normTolerated}`);
  if (allowApplied.length) W(`  allowlisted (exempt): ${allowApplied.length}  [${allowApplied.join(", ")}]`);

  let ok = true;
  if (missing.length) {
    ok = false;
    W(`\n  ✗ MISSING (${missing.length}) — in baseline, not found in any module:`);
    for (const n of missing) W(`      ${n}`);
  }
  if (changed.length) {
    ok = false;
    W(`\n  ✗ CHANGED (${changed.length}) — body differs (not just whitespace):`);
    for (const c of changed) W(`      ${c.name}   (${c.file})`);
  }
  if (dups.length) {
    ok = false;
    W(`\n  ✗ DUPLICATED (${dups.length}) — a baseline function is defined in 2+ places (forgot to delete the original?):`);
    for (const n of dups) W(`      ${n}`);
  }

  if (ok) {
    W(`\n  ✓ FAITHFUL — every baseline function present with an unchanged body.\n`);
  } else {
    W(`\n  ✗ NOT FAITHFUL — see above.`);
    W(`    Refactor-only tool: vs. the shipped 'faithful-baseline' this fails by`);
    W(`    design (report-viewer removal + later feature edits). Only meaningful`);
    W(`    against the ref your current code-move started from.\n`);
  }
  return ok;
}

function runFunctionCheck() {
  const baseline = readFunctionBaseline();
  const { current, dupNames } = collectCurrentFns();
  const result = compareFns(baseline, current);
  const dups = [...dupNames].filter((n) => baseline.has(n));
  return reportFns(baseline, current, result, dups);
}

// --- git and parsing helpers for --wrap and --routes ---

function gitLines(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: GIT_BUFFER, stdio: ["ignore", "pipe", "pipe"] })
    .split("\n")
    .filter(Boolean);
}

// Every file's content at `ref`, through one `git cat-file --batch`.
function gitReadBlobs(ref, files) {
  if (!files.length) return [];
  const input = files.map((file) => `${ref}:${file}`).join("\n") + "\n";
  const out = execFileSync("git", ["cat-file", "--batch"], { cwd: ROOT, input, maxBuffer: GIT_BUFFER });
  const blobs = [];
  let at = 0;
  for (const file of files) {
    const eol = out.indexOf(10, at);
    const header = out.toString("utf8", at, eol);
    const match = /^\S+ blob (\d+)$/.exec(header);
    if (!match) throw new Error(`cannot read ${ref}:${file} (${header})`);
    const size = Number(match[1]);
    blobs.push({ file, code: out.toString("utf8", eol + 1, eol + 1 + size) });
    at = eol + 1 + size + 1;
  }
  return blobs;
}

// A git pathspec glob (`*` within one segment, `**/` any directories) as a RegExp.
function pathspecToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob[i] === "*") re += "[^/]*";
    else re += glob[i].replace(/[.+^${}()|[\]\\?]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const ROUTE_GLOBS = SERVER_GLOBS.filter((glob) => !glob.startsWith("cloudflare/"));

function parseSource(code, label) {
  const read = (sourceType) => parse(code, { ecmaVersion: "latest", sourceType, locations: true });
  try {
    return read("module");
  } catch {
    // a pre-ESM script: try again below
  }
  try {
    return read("script");
  } catch (error) {
    throw new Error(`parse failed for ${label}: ${error.message}`, { cause: error });
  }
}

// --- the wrap check ---

// Tokens compared by their source text: a number's value hides `10n` vs `10`,
// a template chunk's cooked value hides what String.raw sees (`\x41` vs `A`).
// The rest compare by value (a string's cooked value, a name, a keyword).
const TEXT_TOKENS = new Set(["num", "regexp", "template", "invalidTemplate"]);

function tokenValue(token, text) {
  const { value } = token;
  if (value === undefined || value === null || TEXT_TOKENS.has(token.type.label)) return text;
  return String(value);
}

function tokenize(code, label) {
  const read = (sourceType) => [...tokenizer(code, { ecmaVersion: "latest", sourceType, locations: true })];
  let raw;
  try {
    raw = read("module");
  } catch {
    raw = null; // a pre-ESM script: try again below
  }
  try {
    raw ??= read("script");
  } catch (error) {
    throw new Error(`tokenize failed for ${label}: ${error.message}`, { cause: error });
  }
  return raw.map((token) => {
    const text = code.slice(token.start, token.end);
    return { label: token.type.label, value: tokenValue(token, text), text, line: token.loc.start.line, at: `${token.loc.start.line}:${token.loc.start.column + 1}` };
  });
}

function braceDelta(token) {
  if (token.label === "{" || token.label === "${") return 1;
  return token.label === "}" ? -1 : 0;
}

function wrapperAt(tokens, i, fn) {
  const shape = [["export", "export"], ["function", "function"], ["name", fn], ["(", "("], [")", ")"], ["{", "{"]];
  return shape.every(([label, value], k) => tokens[i + k]?.label === label && tokens[i + k].value === value);
}

function findWrappers(tokens, fn) {
  const found = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (depth === 0 && wrapperAt(tokens, i, fn)) found.push(i);
    depth += braceDelta(tokens[i]);
  }
  return found;
}

function matchingClose(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    depth += braceDelta(tokens[i]);
    if (depth === 0) return i;
  }
  return -1;
}

const isRelative = (value) => value.startsWith("./") || value.startsWith("../");

// A moved file's import specifiers are rewritten (`./config.js` ->
// `./core/config.js`), so a relative string also matches when both resolve,
// each from its own file's directory, to the same repo path. Only a string
// token gets that leeway; a TEXT_TOKENS one's value is its source text.
function sameToken(a, b, dirs) {
  if (a?.label !== b?.label) return { same: false };
  if (a.value === b.value) return { same: true };
  const moved = a.label === "string" && isRelative(a.value) && isRelative(b.value)
    && path.posix.join(dirs.old, a.value) === path.posix.join(dirs.now, b.value);
  return { same: moved, moved };
}

// The first index where the streams differ (-1: none), and how many relative
// strings matched only once resolved.
function compareTokens(a, b, dirs) {
  const n = Math.max(a.length, b.length);
  let moved = 0;
  for (let k = 0; k < n; k++) {
    const verdict = sameToken(a[k], b[k], dirs);
    if (!verdict.same) return { k, moved };
    if (verdict.moved) moved++;
  }
  return { k: -1, moved };
}

function describeToken(tokens, k, file) {
  const token = tokens[k];
  if (!token) return `${file}: (end of file, ${tokens.length} token(s))`;
  return `${file}:${token.at}  ${token.label} ${JSON.stringify(token.text)}`;
}

function tokenContext(tokens, k) {
  return tokens.slice(Math.max(0, k - 4), k + 5).map((token) => token.text).join(" ");
}

// The wrapper must hold code and run to the end of the file: an empty one, or
// one closed early, leaves the old body at module top level (run on import).
function wrapperShapeError(tokens, open, close, file) {
  if (close < 0) return `the wrapper opened at ${file}:${tokens[open].at} never closes`;
  if (close === open + 1) {
    return `the wrapper opened at ${file}:${tokens[open].at} is empty (it closes at ${tokens[close].at}); it must enclose the rest of the file`;
  }
  const after = tokens.length - 1 - close;
  if (after > 0) {
    const next = tokens[close + 1];
    return `the wrapper opened at ${file}:${tokens[open].at} closes at ${tokens[close].at}, but ${after} token(s) follow it`
      + ` (first: ${next.label} ${JSON.stringify(next.text)} at ${next.at}); its \`}\` must be the file's last token`;
  }
  return null;
}

// NEW's tokens with the one wrapper removed, or a failure line.
function unwrap(tokens, fn, file) {
  const starts = findWrappers(tokens, fn);
  const shape = `export function ${fn}() {`;
  if (starts.length === 0) return { error: `no top-level \`${shape}\` in ${file}` };
  if (starts.length > 1) {
    return { error: `${starts.length} top-level \`${shape}\` wrappers in ${file} (lines ${starts.map((i) => tokens[i].line).join(", ")}); exactly one is allowed` };
  }
  const [start] = starts;
  const open = start + 5;
  const close = matchingClose(tokens, open);
  const error = wrapperShapeError(tokens, open, close, file);
  if (error) return { error };
  const stripped = tokens.filter((_, i) => (i < start || i > open) && i !== close);
  return { stripped, before: start, span: `${tokens[start].at} .. ${tokens[close].at}` };
}

function wrapInputs() {
  if (!WRAP_FN || WRAP_FN.startsWith("-")) return { error: "--wrap needs a function name (--wrap main)" };
  if (!SOURCE_ARG) return { error: "--wrap needs --source <path>, the wrapped file" };
  const colon = BASELINE_REF.indexOf(":");
  if ((!BASELINE_ARG && !process.env.FAITHFUL_BASELINE) || colon < 0) {
    return { error: "--wrap needs --baseline <gitref>:<path>, the file before the wrap" };
  }
  let oldCode;
  try {
    oldCode = execFileSync("git", ["show", BASELINE_REF], { cwd: ROOT, encoding: "utf8", maxBuffer: GIT_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    return { error: `cannot read baseline ${BASELINE_REF}: ${String(error.stderr || error.message).trim()}` };
  }
  const newPath = path.isAbsolute(SOURCE_ARG) ? SOURCE_ARG : path.join(ROOT, SOURCE_ARG);
  if (!fs.existsSync(newPath)) return { error: `--source ${SOURCE_ARG} does not exist` };
  const dirs = {
    old: path.posix.dirname(BASELINE_REF.slice(colon + 1)),
    now: path.dirname(path.relative(ROOT, newPath)).split(path.sep).join("/"),
  };
  return { oldCode, newCode: fs.readFileSync(newPath, "utf8"), dirs };
}

function runWrapCheck() {
  W("");
  W(`Wrap faithful check  (old: ${BASELINE_REF}, new: ${SOURCE_ARG}, wrapper: export function ${WRAP_FN}() { … })`);
  const inputs = wrapInputs();
  if (inputs.error) {
    W(`  ✗ FAIL: ${inputs.error}\n`);
    return false;
  }
  let oldTokens;
  let newTokens;
  try {
    oldTokens = tokenize(inputs.oldCode, BASELINE_REF);
    newTokens = tokenize(inputs.newCode, SOURCE_ARG);
  } catch (error) {
    W(`  ✗ FAIL: ${error.message}\n`);
    return false;
  }
  const unwrapped = unwrap(newTokens, WRAP_FN, SOURCE_ARG);
  if (unwrapped.error) {
    W(`  ✗ NOT FAITHFUL: ${unwrapped.error}\n`);
    return false;
  }
  const { stripped, before, span } = unwrapped;
  W(`  old tokens         : ${oldTokens.length}`);
  W(`  new tokens         : ${newTokens.length}  (wrapper ${span}, 7 tokens dropped)`);
  if (before) W(`  above the wrapper  : ${before} token(s), lines ${newTokens[0].line}..${newTokens[before - 1].line}  (still module top level)`);
  const { k, moved } = compareTokens(oldTokens, stripped, inputs.dirs);
  if (moved) W(`  moved specifiers   : ${moved}  (relative strings equal once resolved from each file's directory)`);
  if (k < 0) {
    W(`\n  ✓ FAITHFUL — the new file is the old one inside \`export function ${WRAP_FN}() { … }\`, token for token.\n`);
    return true;
  }
  W(`\n  ✗ NOT FAITHFUL — first difference at token ${k + 1} (wrapper dropped):`);
  W(`      old  ${describeToken(oldTokens, k, BASELINE_REF)}`);
  W(`      new  ${describeToken(stripped, k, SOURCE_ARG)}`);
  W(`      old context: ${tokenContext(oldTokens, k)}`);
  W(`      new context: ${tokenContext(stripped, k)}\n`);
  return false;
}

// --- the route check ---

const ROUTE_METHODS = new Map(Object.entries({
  get: "GET", post: "POST", put: "PUT", patch: "PATCH", delete: "DELETE",
  all: "ALL", options: "OPTIONS", head: "HEAD", postJson: "POST", use: "USE",
}));

function literalPath(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

// A use() argument that is plainly a handler, never a path.
const HANDLER_NODES = new Set(["ArrowFunctionExpression", "FunctionExpression", "CallExpression", "NewExpression", "SpreadElement"]);

// The three classes of registration, in report order.
const ROUTE_KINDS = [["literal", "literal path"], ["expression", "non-literal path"], ["pathless", "path-less use"]];

function routeCall(node) {
  if (node.type !== "CallExpression" || !node.arguments.length) return null;
  const { callee } = node;
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return null;
  const method = ROUTE_METHODS.get(callee.property.name);
  return method ? { method, args: node.arguments } : null;
}

// A registration's class, key and handler source (every argument after the
// path), or null for a call that registers nothing: a literal that is not a
// "/" path, or a path with no handler after it. A literal path is keyed later
// (the table may resolve it); a non-literal one by its source (`USE mount`,
// "POST `${base}/dismiss`"); a path-less use by all of its arguments, so a
// changed one is MISSING + ADDED.
function registrationOf(node, code) {
  const call = routeCall(node);
  if (!call) return null;
  const { method, args } = call;
  const [first] = args;
  const sourceOf = (from, to = args.length - 1) => code.slice(args[from].start, args[to].end);
  const literal = literalPath(first);
  if (method === "USE" && (HANDLER_NODES.has(first.type) || (args.length === 1 && literal === null))) {
    const raw = sourceOf(0);
    return { kind: "pathless", method, key: `USE (no path) ${normalizeBody(raw)}`, raw };
  }
  if (args.length < 2) return null;
  if (literal !== null) return literal.startsWith("/") ? { kind: "literal", method, path: literal, raw: sourceOf(1) } : null;
  return { kind: "expression", method, key: `${method} ${normalizeBody(sourceOf(0, 0))}`, raw: sourceOf(1) };
}

function walkAst(root, visit) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    visit(node);
    for (const value of Object.values(node)) {
      for (const child of [value].flat()) {
        if (child && typeof child === "object" && typeof child.type === "string") stack.push(child);
      }
    }
  }
}

function collectRoutes({ file, code }) {
  const found = [];
  walkAst(parseSource(code, file), (node) => {
    const registration = registrationOf(node, code);
    if (!registration) return;
    found.push({ ...registration, file, line: node.loc.start.line, start: node.start, norm: normalizeBody(registration.raw) });
  });
  return found.sort((a, b) => a.start - b.start);
}

function baselineSpec() {
  const spec = BASELINE_ARG || "HEAD";
  const colon = spec.indexOf(":");
  if (colon < 0) return { spec, ref: spec, paths: null };
  const paths = spec.slice(colon + 1).split(",").map((p) => p.trim()).filter(Boolean);
  return { spec, ref: spec.slice(0, colon), paths: paths.length ? paths : null };
}

function baselineFiles(ref, paths) {
  if (!paths) {
    const globs = ROUTE_GLOBS.map(pathspecToRegExp);
    return gitLines(["ls-tree", "-r", "--name-only", ref]).filter((file) => globs.some((re) => re.test(file)));
  }
  const files = [];
  for (const entry of paths) {
    const listed = gitLines(["ls-tree", "-r", "--name-only", ref, "--", entry]);
    if (!listed.length) throw new Error(`${ref}:${entry} is not in that tree`);
    if (listed.length === 1 && listed[0] === entry) files.push(entry);
    else files.push(...listed.filter((file) => file.endsWith(".js")));
  }
  return [...new Set(files)];
}

function oldRouteTree() {
  const { spec, ref, paths } = baselineSpec();
  const label = paths ? spec : `${ref} (server globs)`;
  return { label, sources: gitReadBlobs(ref, baselineFiles(ref, paths)) };
}

function newRouteTree() {
  const read = (file) => ({ file, code: fs.readFileSync(path.join(ROOT, file), "utf8") });
  if (!SOURCE_ARG && !TREE_ARG) return { label: "working tree (server globs)", sources: listFiles(ROUTE_GLOBS, { cwd: ROOT }).map(read) };
  const files = currentFiles({ defaults: false }).map((file) => path.relative(ROOT, file));
  return { label: [SOURCE_ARG, TREE_ARG].filter(Boolean).join(","), sources: files.map(read) };
}

// method -> Set(full path), from a probe-route-table snapshot.
function loadRouteTable(file) {
  const json = JSON.parse(fs.readFileSync(path.isAbsolute(file) ? file : path.join(ROOT, file), "utf8"));
  const byMethod = new Map();
  const add = (method, routePath) => {
    if (typeof routePath !== "string") return;
    if (!byMethod.has(method)) byMethod.set(method, new Set());
    byMethod.get(method).add(routePath);
  };
  for (const row of json.routes ?? []) add(String(row.method).toUpperCase(), row.path);
  for (const row of json.middleware ?? []) add("USE", row.path);
  if (!byMethod.size) throw new Error(`${file} holds no routes[] or middleware[] rows`);
  return byMethod;
}

// The literal itself when the table has it (or no table, or no single match);
// otherwise the one table path of that method that ends with it.
function resolveFullPath(table, method, literal) {
  const paths = table?.get(method);
  if (!paths || paths.has(literal) || literal === "/") return literal;
  const hits = [...paths].filter((full) => full.length > literal.length && full.endsWith(literal));
  return hits.length === 1 ? hits[0] : literal;
}

function groupRoutes(sources, table) {
  const groups = new Map();
  const kinds = Object.fromEntries(ROUTE_KINDS.map(([kind]) => [kind, 0]));
  let count = 0;
  let resolved = 0;
  for (const source of sources) {
    for (const registration of collectRoutes(source)) {
      let { key } = registration;
      if (registration.kind === "literal") {
        const full = resolveFullPath(table, registration.method, registration.path);
        if (full !== registration.path) resolved++;
        key = `${registration.method} ${full}`;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ...registration, key });
      kinds[registration.kind]++;
      count++;
    }
  }
  return { groups, count, kinds, resolved, files: sources.length };
}

// Identical handlers pair first, so a duplicate that moved files still finds
// its twin; what is left pairs in source order.
function pairGroup(olds, news) {
  const restNew = [...news];
  const restOld = [];
  const pairs = [];
  for (const old of olds) {
    const i = restNew.findIndex((candidate) => candidate.norm === old.norm);
    if (i >= 0) pairs.push([old, restNew.splice(i, 1)[0]]);
    else restOld.push(old);
  }
  const n = Math.min(restOld.length, restNew.length);
  for (let i = 0; i < n; i++) pairs.push([restOld[i], restNew[i]]);
  return { pairs, missing: restOld.slice(n), added: restNew.slice(n) };
}

// Registration order: Express dispatches in it. Pairs whose old registrations
// share a file and whose new ones share a file keep their relative order (a
// whole block moved into another file keeps its own order); the snapshot of
// probe-route-table pins the order across files. Each adjacent inversion is
// reported, so two identically keyed layers (core's anonymous `use /` gates)
// that swap fail here.
function reorderedPairs(pairs) {
  const byFiles = new Map();
  for (const pair of pairs) {
    const at = `${pair[0].file}\0${pair[1].file}`;
    if (!byFiles.has(at)) byFiles.set(at, []);
    byFiles.get(at).push(pair);
  }
  const reordered = [];
  for (const group of byFiles.values()) {
    group.sort((a, b) => a[0].start - b[0].start);
    for (let i = 1; i < group.length; i++) {
      if (group[i - 1][1].start > group[i][1].start) reordered.push({ before: group[i - 1], after: group[i] });
    }
  }
  return reordered;
}

function compareRoutes(oldGroups, newGroups) {
  const result = { identical: 0, reindent: 0, changed: [], missing: [], added: [], dups: [], reordered: [] };
  const allPairs = [];
  const keys = [...new Set([...oldGroups.keys(), ...newGroups.keys()])].sort();
  for (const key of keys) {
    const olds = oldGroups.get(key) ?? [];
    const news = newGroups.get(key) ?? [];
    if (olds.length > 1 || news.length > 1) result.dups.push({ key, olds, news });
    const { pairs, missing, added } = pairGroup(olds, news);
    result.missing.push(...missing);
    result.added.push(...added);
    allPairs.push(...pairs);
    for (const [old, now] of pairs) {
      if (old.raw === now.raw) result.identical++;
      else if (old.norm === now.norm) result.reindent++;
      else result.changed.push({ key, old, now });
    }
  }
  result.reordered = reorderedPairs(allPairs);
  return result;
}

const where = (registration) => `${registration.file}:${registration.line}`;

// A key for the report: a path-less use's key is its whole handler source.
const KEY_WIDTH = 100;
const shown = (key) => (key.length > KEY_WIDTH ? `${key.slice(0, KEY_WIDTH - 1)}…` : key);

const kindCounts = (tree) => ROUTE_KINDS.map(([kind, label]) => `${label} ${tree.kinds[kind]}`).join(", ");

function textDifference(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const cut = (s) => JSON.stringify(`${i > 30 ? "…" : ""}${s.slice(Math.max(0, i - 30), i + 30)}${s.length > i + 30 ? "…" : ""}`);
  return { old: cut(a), now: cut(b) };
}

function reportRouteFailures(result) {
  if (result.changed.length) {
    W(`\n  ✗ CHANGED (${result.changed.length}) — handler differs (not just whitespace):`);
    for (const { key, old, now } of result.changed) {
      const diff = textDifference(old.norm, now.norm);
      W(`      ${shown(key)}   old ${where(old)}   new ${where(now)}`);
      W(`          old: ${diff.old}`);
      W(`          new: ${diff.now}`);
    }
  }
  if (result.missing.length) {
    W(`\n  ✗ MISSING (${result.missing.length}) — registered in the old tree, not in the new one:`);
    for (const registration of result.missing) W(`      ${shown(registration.key)}   (${where(registration)})`);
  }
  if (result.added.length) {
    W(`\n  ✗ ADDED (${result.added.length}) — registered in the new tree, not in the old one:`);
    for (const registration of result.added) W(`      ${shown(registration.key)}   (${where(registration)})`);
  }
  // A long path-less key is cut in the lists above: show where each changed one differs.
  const missingUses = result.missing.filter((r) => r.kind === "pathless");
  const addedUses = result.added.filter((r) => r.kind === "pathless");
  for (let i = 0; i < Math.min(missingUses.length, addedUses.length); i++) {
    const diff = textDifference(missingUses[i].norm, addedUses[i].norm);
    W(`      path-less use ${where(missingUses[i])} -> ${where(addedUses[i])}   old: ${diff.old}   new: ${diff.now}`);
  }
  if (result.reordered.length) {
    W(`\n  ✗ REORDERED (${result.reordered.length}) — registered in the other order (Express dispatches in registration order):`);
    for (const { before, after } of result.reordered) {
      W(`      ${shown(before[0].key)} (old ${where(before[0])}, new ${where(before[1])})`);
      W(`        now after ${shown(after[0].key)} (old ${where(after[0])}, new ${where(after[1])})`);
    }
  }
}

function reportRoutes(oldTree, newTree, result) {
  W(`  old registrations  : ${oldTree.count}  (across ${oldTree.files} file(s))  ${kindCounts(oldTree)}`);
  W(`  new registrations  : ${newTree.count}  (across ${newTree.files} file(s))  ${kindCounts(newTree)}`);
  W(`  byte-identical     : ${result.identical}`);
  W(`  reindent-only (ok) : ${result.reindent}`);
  if (TABLE_ARG) W(`  table-resolved     : old ${oldTree.resolved}, new ${newTree.resolved}  (${TABLE_ARG})`);
  if (result.dups.length) {
    W(`\n  ! DUPLICATE (${result.dups.length}) — one key registered 2+ times in a tree (paired by identical handler, then source order):`);
    for (const { key, olds, news } of result.dups) {
      W(`      ${shown(key)}   old x${olds.length} (${olds.map(where).join(", ")})   new x${news.length} (${news.map(where).join(", ")})`);
    }
  }
  reportRouteFailures(result);
  const ok = !result.changed.length && !result.missing.length && !result.added.length && !result.reordered.length;
  if (ok) W(`\n  ✓ FAITHFUL — every route pairs with an unchanged handler, in its order.\n`);
  else W(`\n  ✗ NOT FAITHFUL — see above.\n`);
  return ok;
}

function runRouteCheck() {
  W("");
  let labels;
  let oldTree;
  let newTree;
  try {
    if (argv.includes("--table") && (!TABLE_ARG || TABLE_ARG.startsWith("-"))) throw new Error("--table needs a route-table snapshot file");
    const table = TABLE_ARG ? loadRouteTable(TABLE_ARG) : null;
    const oldSide = oldRouteTree();
    const newSide = newRouteTree();
    labels = `old: ${oldSide.label}, new: ${newSide.label}`;
    oldTree = groupRoutes(oldSide.sources, table);
    newTree = groupRoutes(newSide.sources, table);
  } catch (error) {
    W(`Route faithful check${labels ? `  (${labels})` : ""}`);
    W(`  ✗ FAIL: ${String(error.stderr || error.message).trim()}\n`);
    return false;
  }
  W(`Route faithful check  (${labels})`);
  return reportRoutes(oldTree, newTree, compareRoutes(oldTree.groups, newTree.groups));
}

function main() {
  let ok = true;
  if (FUNCTIONS) ok = runFunctionCheck() && ok;
  if (WRAP) ok = runWrapCheck() && ok;
  if (ROUTES) ok = runRouteCheck() && ok;
  process.exit(ok ? 0 : 1);
}

main();
