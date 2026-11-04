// scripts/verify-appjs-faithful.mjs's move checks (phase 4 increment 4.15):
// --routes pairs route registrations across an old (git ref) and a new
// (working) tree, --wrap proves a whole-file `export function main() { … }`
// wrap token-faithful. Each case builds a throwaway git repo of fictional acme
// modules, commits the OLD tree, writes the NEW one over it and runs the tool
// as a child process from that repo (it reads process.cwd()).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOOL = path.join(ROOT, "scripts/verify-appjs-faithful.mjs");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-verify-faithful-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const lines = (...rows) => `${rows.join("\n")}\n`;

const OLD_SERVER = lines(
  "// acme fixture server: the routes the self-test moves.",
  'import express from "express";',
  'import { acmeStore } from "./acme-store.js";',
  "",
  "const app = express();",
  "const counter = { value: 0 };",
  "",
  'app.get("/api/acme/widgets", (req, res) => {',
  "  res.json({ widgets: acmeStore.list() });",
  "});",
  "",
  'app.post("/api/acme/widgets", (req, res) => {',
  "  const widget = acmeStore.add(req.body);",
  "  res.status(201).json(widget);",
  "});",
  "",
  "const router = express.Router();",
  'router.postJson("/sprockets", (req, res) => {',
  "  counter.value += 1;",
  "  res.json({ ok: true, count: counter.value });",
  "});",
  'app.use("/api/acme", router);',
  "",
  "app.listen(0);",
);

// The faithful move: the two widget routes go to src/acme/routes.js inside an
// exported register function, re-indented.
const MOVED_SERVER = lines(
  'import express from "express";',
  'import { acmeStore } from "./acme-store.js";',
  'import { registerAcmeRoutes } from "./src/acme/routes.js";',
  "",
  "const app = express();",
  "const counter = { value: 0 };",
  "",
  "registerAcmeRoutes(app, { acmeStore });",
  "",
  "const router = express.Router();",
  'router.postJson("/sprockets", (req, res) => {',
  "  counter.value += 1;",
  "  res.json({ ok: true, count: counter.value });",
  "});",
  'app.use("/api/acme", router);',
  "",
  "app.listen(0);",
);

const MOVED_ROUTES = lines(
  "export function registerAcmeRoutes(app, { acmeStore }) {",
  '    app.get("/api/acme/widgets", (req, res) => {',
  "        res.json({ widgets: acmeStore.list() });",
  "    });",
  "",
  '    app.post("/api/acme/widgets", (req, res) => {',
  "        const widget = acmeStore.add(req.body);",
  "        res.status(201).json(widget);",
  "    });",
  "}",
);

const OLD_DAEMON = lines(
  "// acme fixture daemon: the file the self-test wraps.",
  'import fs from "node:fs";',
  'import { acmeParse } from "./acme-parse.js";',
  "",
  "const options = acmeParse(process.argv.slice(2));",
  "let ticks = 0;",
  "function tick() {",
  "  ticks += 1;",
  "  if (ticks > options.max) process.exit(0);",
  "  fs.appendFileSync(options.log, `acme tick ${ticks} of ${options.max}\\n`);",
  "}",
  "setInterval(tick, /^\\d+$/.test(options.every) ? Number(options.every) : 1000);",
);

// A root file moved to src/acme/main.js and wrapped without re-indenting:
// its third line's import specifier is rewritten for the new directory, and
// its comment changes.
function wrapped(body = OLD_DAEMON, { fn = "main", from = "./acme-parse.js", specifier = "../../acme-parse.js" } = {}) {
  const [comment, importFirst, importSecond, ...rest] = body.trimEnd().split("\n");
  return lines(
    `${comment} (moved)`,
    importFirst,
    importSecond.replace(from, specifier),
    `export function ${fn}() {`,
    ...rest,
    "}",
  );
}

// No GIT_DIR/GIT_INDEX_FILE from a calling hook may point git (ours or the
// tool's) at another repo, and no FAITHFUL_BASELINE may pick the baseline.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && key !== "FAITHFUL_BASELINE"));

let repoCount = 0;
function git(cwd, ...args) {
  const config = ["user.email=probe@example.invalid", "user.name=probe", "commit.gpgsign=false", "core.hooksPath=/dev/null"];
  return execFileSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: ENV,
  });
}

function write(repo, files) {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

// A repo whose HEAD holds the OLD tree (plus `oldFiles`), then the NEW files
// written over it.
function fixtureRepo(newFiles = {}, oldFiles = {}) {
  const repo = path.join(TMP, `repo-${++repoCount}`);
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  write(repo, {
    "server.js": OLD_SERVER,
    "daemon.js": OLD_DAEMON,
    "acme-store.js": "export const acmeStore = {};\n",
    "lib/acme-util.js": 'export const acmeUtil = (app) => app.get("/api/acme/util", (req, res) => res.end());\n',
    ...oldFiles,
  });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "acme baseline");
  write(repo, newFiles);
  return repo;
}

function run(repo, ...args) {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd: repo, encoding: "utf8", env: ENV });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const FAITHFUL_MOVE = { "server.js": MOVED_SERVER, "src/acme/routes.js": MOVED_ROUTES };

// --- --routes ---

test("--routes: a faithful, re-indented move into src/acme/routes.js passes", () => {
  const repo = fixtureRepo(FAITHFUL_MOVE);
  const { status, out } = run(repo, "--routes");
  assert.equal(status, 0, out);
  assert.match(out, /old registrations {2}: 4 {2}\(across 3 file\(s\)\)/);
  assert.match(out, /new registrations {2}: 4 {2}\(across 4 file\(s\)\)/);
  assert.match(out, /byte-identical {5}: 2/);
  assert.match(out, /reindent-only \(ok\) : 2/);
  assert.match(out, /✓ FAITHFUL/);
  assert.doesNotMatch(out, /Faithful-move check/, "the function check stays off without --factories/--functions");
});

test("--routes: explicit --baseline paths and --source/--tree lists pass too", () => {
  const repo = fixtureRepo(FAITHFUL_MOVE);
  const { status, out } = run(repo, "--routes", "--baseline", "HEAD:server.js", "--source", "server.js", "--tree", "src/acme");
  assert.equal(status, 0, out);
  assert.match(out, /old: HEAD:server\.js, new: server\.js,src\/acme/);
  // A directory on either side: lib/ (not a server glob) holds one more route.
  const dir = run(repo, "--routes", "--baseline", "HEAD:server.js,lib", "--tree", "server.js,src,lib");
  assert.equal(dir.status, 0, dir.out);
  assert.match(dir.out, /old registrations {2}: 5 {2}\(across 2 file\(s\)\)/);
  assert.match(dir.out, /new registrations {2}: 5 {2}\(across 3 file\(s\)\)/);
});

test("--routes: one changed handler token fails, naming the route and both places", () => {
  const repo = fixtureRepo({ ...FAITHFUL_MOVE, "src/acme/routes.js": MOVED_ROUTES.replace("status(201)", "status(200)") });
  const { status, out } = run(repo, "--routes");
  assert.equal(status, 1, out);
  assert.match(out, /✗ CHANGED \(1\)/);
  assert.match(out, /POST \/api\/acme\/widgets {3}old server\.js:12 {3}new src\/acme\/routes\.js:6/);
  assert.match(out, /old: ".*status\(201\)/);
  assert.match(out, /new: ".*status\(200\)/);
  assert.match(out, /✗ NOT FAITHFUL/);
});

test("--routes: a dropped route is MISSING, an added one ADDED", () => {
  const dropped = MOVED_ROUTES.split("\n").filter((_, i) => i < 1 || i > 4).join("\n");
  const missing = run(fixtureRepo({ ...FAITHFUL_MOVE, "src/acme/routes.js": dropped }), "--routes");
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /✗ MISSING \(1\)[^\n]*\n {6}GET \/api\/acme\/widgets {3}\(server\.js:8\)/);

  const extra = MOVED_ROUTES.replace(/}\n$/, '    app.delete("/api/acme/widgets/:id", (req, res) => res.end());\n}\n');
  const added = run(fixtureRepo({ ...FAITHFUL_MOVE, "src/acme/routes.js": extra }), "--routes");
  assert.equal(added.status, 1, added.out);
  assert.match(added.out, /✗ ADDED \(1\)[^\n]*\n {6}DELETE \/api\/acme\/widgets\/:id {3}\(src\/acme\/routes\.js:10\)/);
  assert.doesNotMatch(added.out, /MISSING|CHANGED/);
});

test("--routes: a key registered twice is listed as DUPLICATE and the extra one fails as ADDED", () => {
  const twice = MOVED_ROUTES.replace(/}\n$/, '    app.get("/api/acme/widgets", (req, res) => res.end());\n}\n');
  const { status, out } = run(fixtureRepo({ ...FAITHFUL_MOVE, "src/acme/routes.js": twice }), "--routes");
  assert.equal(status, 1, out);
  assert.match(out, /! DUPLICATE \(1\)[^\n]*\n {6}GET \/api\/acme\/widgets {3}old x1 \(server\.js:8\) {3}new x2 \(src\/acme\/routes\.js:2, src\/acme\/routes\.js:10\)/);
  assert.match(out, /✗ ADDED \(1\)[^\n]*\n {6}GET \/api\/acme\/widgets {3}\(src\/acme\/routes\.js:10\)/);
  assert.doesNotMatch(out, /CHANGED/, "the identical handler pairs first");
});

test("--routes --table: a router-relative literal resolves to its full path", () => {
  // The 4.18 shape: the widget routes move onto the mounted router as
  // router.get("/widgets", …), so only the table knows their full path.
  const onRouter = {
    "server.js": OLD_SERVER
      .replace(/app\.get\("\/api\/acme\/widgets"[\s\S]*?\n}\);\n\napp\.post\("\/api\/acme\/widgets"[\s\S]*?\n}\);\n\n/, "")
      .replace("const router = express.Router();\n", "const router = express.Router();\nregisterAcmeRoutes(router, { acmeStore });\n"),
    "src/acme/routes.js": MOVED_ROUTES.replaceAll("app", "router").replaceAll('"/api/acme/widgets"', '"/widgets"'),
  };
  const repo = fixtureRepo(onRouter);
  const table = {
    routes: [
      { kind: "route", method: "GET", path: "/api/acme/widgets", stack: ["<anonymous>"] },
      { kind: "route", method: "POST", path: "/api/acme/sprockets", stack: ["requireJson", "<anonymous>"], jsonOnly: true },
      { kind: "route", method: "POST", path: "/api/acme/widgets", stack: ["<anonymous>"] },
    ],
    middleware: [{ kind: "use", path: "/api/acme", name: "router" }],
  };
  write(repo, { "route-table.json": JSON.stringify(table) });

  const bare = run(repo, "--routes");
  assert.equal(bare.status, 1, bare.out);
  assert.match(bare.out, /✗ MISSING \(2\)/);
  assert.match(bare.out, /✗ ADDED \(2\)[^\n]*\n {6}GET \/widgets /);

  const resolved = run(repo, "--routes", "--table", "route-table.json");
  assert.equal(resolved.status, 0, resolved.out);
  assert.match(resolved.out, /table-resolved {5}: old 1, new 3 {2}\(route-table\.json\)/);
  assert.match(resolved.out, /reindent-only \(ok\) : 2/);

  // Two GET rows ending in /widgets: ambiguous, so the literal stays.
  table.routes.push({ kind: "route", method: "GET", path: "/api/other/widgets", stack: ["<anonymous>"] });
  write(repo, { "route-table.json": JSON.stringify(table) });
  const ambiguous = run(repo, "--routes", "--table", "route-table.json");
  assert.equal(ambiguous.status, 1, ambiguous.out);
  assert.match(ambiguous.out, /✗ ADDED \(1\)[^\n]*\n {6}GET \/widgets /);
});

// Registrations without a literal path: a path-less gate and body parser, a
// template-path route and a name-path mount in a loop. The calls that register
// nothing (a one-argument settings read, a client call on a literal that is
// not a "/" path) are not counted.
const OLD_MIDDLEWARE = lines(
  'import express from "express";',
  "",
  "export function mountAcme(app, { base, mounts, acmeGate, acmeClient }) {",
  '  const mode = app.get("env");',
  "  app.use((req, res, next) => {",
  "    if (acmeGate.allows(req)) {",
  "      next();",
  "      return;",
  "    }",
  '    res.status(403).json({ error: "acme gate", mode });',
  "  });",
  '  app.use(express.json({ limit: "1mb" }));',
  "  app.post(`${base}/dismiss`, (req, res) => {",
  "    acmeGate.dismiss(req.body.ids);",
  '    acmeClient.post("acme.notify", { ids: req.body.ids });',
  "    res.json({ ok: true });",
  "  });",
  "  for (const { mount, dir, files } of mounts) {",
  "    app.use(mount, express.static(dir, { index: false, files }));",
  "  }",
  "}",
);
const WITH_MIDDLEWARE = { "src/acme/middleware.js": OLD_MIDDLEWARE };

function middlewareRun(edit) {
  const repo = fixtureRepo({ "src/acme/middleware.js": edit(OLD_MIDDLEWARE) }, WITH_MIDDLEWARE);
  return run(repo, "--routes");
}

test("--routes: path-less, template-path and name-path registrations are counted and pass unchanged", () => {
  // Moved one directory down and re-indented.
  const repo = fixtureRepo({ "src/acme/http/middleware.js": OLD_MIDDLEWARE.replaceAll("\n  ", "\n    ") }, WITH_MIDDLEWARE);
  fs.rmSync(path.join(repo, "src/acme/middleware.js"));
  const { status, out } = run(repo, "--routes");
  assert.equal(status, 0, out);
  const counts = "literal path 4, non-literal path 2, path-less use 2";
  assert.match(out, new RegExp(`old registrations {2}: 8 {2}\\(across 4 file\\(s\\)\\) {2}${counts}`));
  assert.match(out, new RegExp(`new registrations {2}: 8 {2}\\(across 4 file\\(s\\)\\) {2}${counts}`));
  assert.match(out, /byte-identical {5}: 6\n {2}reindent-only \(ok\) : 2/);
  assert.match(out, /✓ FAITHFUL/);
});

test("--routes: a changed path-less use fails as MISSING + ADDED", () => {
  const { status, out } = middlewareRun((code) => code.replace("if (acmeGate.allows(req))", "if (true || acmeGate.allows(req))"));
  assert.equal(status, 1, out);
  assert.match(out, /✗ MISSING \(1\)[^\n]*\n {6}USE \(no path\) \(req, res, next\) => \{ if \(acmeGate\.allows\(req\)\)[^\n]* {3}\(src\/acme\/middleware\.js:5\)/);
  assert.match(out, /✗ ADDED \(1\)[^\n]*\n {6}USE \(no path\) \(req, res, next\) => \{ if \(true \|\| acmeGate[^\n]* {3}\(src\/acme\/middleware\.js:5\)/);
  assert.doesNotMatch(out, /CHANGED/);

  const parser = middlewareRun((code) => code.replace('limit: "1mb"', 'limit: "10mb"'));
  assert.equal(parser.status, 1, parser.out);
  assert.match(parser.out, /✗ MISSING \(1\)[^\n]*\n {6}USE \(no path\) express\.json\(\{ limit: "1mb" \}\)/);
  assert.match(parser.out, /✗ ADDED \(1\)[^\n]*\n {6}USE \(no path\) express\.json\(\{ limit: "10mb" \}\)/);
});

test("--routes: two path-less gates that swap fail as REORDERED; a route moved past a gate too", () => {
  const gate = (name) => lines(`  app.use((req, res, next) => ${name}(req, res, next));`);
  const OLD = lines('import { acmeTrust, acmeToken } from "./acme-gates.js";', "", "export function mountGates(app) {")
    + gate("acmeTrust") + gate("acmeToken") + lines('  app.get("/api/acme/ping", (_req, res) => res.json({ ok: true }));', "}");
  const old = { "src/acme/gates.js": OLD };
  const swapped = OLD.replace(gate("acmeTrust") + gate("acmeToken"), gate("acmeToken") + gate("acmeTrust"));
  const repo = fixtureRepo({ "src/acme/gates.js": swapped }, old);
  const { status, out } = run(repo, "--routes");
  assert.equal(status, 1, out);
  assert.match(out, /✗ REORDERED \(1\)[^\n]*\n {6}USE \(no path\) \(req, res, next\) => acmeTrust\(req, res, next\) \(old src\/acme\/gates\.js:4, new src\/acme\/gates\.js:5\)/);
  assert.doesNotMatch(out, /CHANGED|MISSING|ADDED/);

  const early = OLD.replace(gate("acmeTrust"), "").replace("export function mountGates(app) {\n",
    'export function mountGates(app) {\n  app.get("/api/acme/ping", (_req, res) => res.json({ ok: true }));\n' + gate("acmeTrust"))
    .replace(/\n {2}app\.get\("\/api\/acme\/ping"[^\n]*\n\}\n$/, "\n}\n");
  const moved = run(fixtureRepo({ "src/acme/gates.js": early }, old), "--routes");
  assert.equal(moved.status, 1, moved.out);
  assert.match(moved.out, /✗ REORDERED \(1\)[^\n]*\n {6}USE \(no path\) \(req, res, next\) => acmeToken[^\n]*\n {8}now after GET \/api\/acme\/ping/);
  assert.doesNotMatch(moved.out, /CHANGED|MISSING|ADDED/);
  // The same three, moved together into another file in their order, pass.
  const together = fixtureRepo({ "src/acme/http/gates.js": OLD.replace("./acme-gates.js", "../acme-gates.js") }, old);
  fs.rmSync(path.join(together, "src/acme/gates.js"));
  const kept = run(together, "--routes");
  assert.equal(kept.status, 0, kept.out);
});

test("--routes: a changed handler behind a template path fails as CHANGED", () => {
  const { status, out } = middlewareRun((code) => code.replace("(req, res) => {\n", "(req, res) => {\n    return res.json({ ok: true });\n"));
  assert.equal(status, 1, out);
  assert.match(out, /✗ CHANGED \(1\)[^\n]*\n {6}POST `\$\{base\}\/dismiss` {3}old src\/acme\/middleware\.js:13 {3}new src\/acme\/middleware\.js:13/);
  assert.match(out, /new: "\(req, res\) => \{ return res\.json/);
});

test("--routes: a changed mount in a name-path loop fails as CHANGED", () => {
  const { status, out } = middlewareRun((code) => code.replace("{ index: false, files }", "{ index: false }"));
  assert.equal(status, 1, out);
  assert.match(out, /✗ CHANGED \(1\)[^\n]*\n {6}USE mount {3}old src\/acme\/middleware\.js:19 {3}new src\/acme\/middleware\.js:19/);
  assert.match(out, /old: ".*index: false, files \}\)"/);
});

test("--routes: an unreadable old tree fails with a message, not a stack", () => {
  const { status, out } = run(fixtureRepo(), "--routes", "--baseline", "HEAD:acme-missing");
  assert.equal(status, 1, out);
  assert.match(out, /✗ FAIL: HEAD:acme-missing is not in that tree/);
});

// --- --wrap ---

test("--wrap: a body wrapped in export function main() without re-indenting passes", () => {
  const repo = fixtureRepo({ "src/acme/main.js": wrapped() });
  const { status, out } = run(repo, "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(status, 0, out);
  assert.match(out, /wrapper 4:1 \.\. 14:1, 7 tokens dropped/);
  assert.match(out, /moved specifiers {3}: 1/);
  assert.match(out, /✓ FAITHFUL/);
});

test("--wrap: one changed token fails with line:column in both files and context", () => {
  const repo = fixtureRepo({ "src/acme/main.js": wrapped(OLD_DAEMON.replace("ticks > options.max", "ticks >= options.max")) });
  const { status, out } = run(repo, "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(status, 1, out);
  assert.match(out, /old {2}HEAD:daemon\.js:9:13 {2}<\/>\/<=\/>= ">"/);
  assert.match(out, /new {2}src\/acme\/main\.js:10:13 {2}<\/>\/<=\/>= ">="/);
  assert.match(out, /old context: ; if \( ticks > options \. max \)/);
  assert.match(out, /new context: ; if \( ticks >= options \. max \)/);
});

test("--wrap: a specifier that resolves elsewhere is a difference", () => {
  const repo = fixtureRepo({ "src/acme/main.js": wrapped(OLD_DAEMON, { specifier: "../acme-parse.js" }) });
  const { status, out } = run(repo, "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(status, 1, out);
  assert.match(out, /old {2}HEAD:daemon\.js:3:27 {2}string "\\"\.\/acme-parse\.js\\""/);
});

test("--wrap: no wrapper, the wrong name or two wrappers fail", () => {
  const unwrapped = run(fixtureRepo({ "src/acme/main.js": OLD_DAEMON }), "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(unwrapped.status, 1, unwrapped.out);
  assert.match(unwrapped.out, /no top-level `export function main\(\) \{` in src\/acme\/main\.js/);

  const renamed = run(fixtureRepo({ "src/acme/main.js": wrapped(OLD_DAEMON, { fn: "start" }) }),
    "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(renamed.status, 1, renamed.out);
  assert.match(renamed.out, /no top-level `export function main\(\) \{`/);

  const halves = wrapped().replace("let ticks = 0;\n", "let ticks = 0;\n}\nexport function main() {\n");
  const twice = run(fixtureRepo({ "src/acme/main.js": halves }), "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(twice.status, 1, twice.out);
  assert.match(twice.out, /2 top-level `export function main\(\) \{` wrappers in src\/acme\/main\.js \(lines 4, 9\); exactly one is allowed/);
});

test("--wrap: a wrapper closed before the end of the file fails", () => {
  // The `}` moves up above setInterval, which stays at module top level.
  const early = wrapped().replace(/}\n$/, "").replace("setInterval(", "}\nsetInterval(");
  const { status, out } = run(fixtureRepo({ "src/acme/main.js": early }), "--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js");
  assert.equal(status, 1, out);
  assert.match(out, /✗ NOT FAITHFUL: the wrapper opened at src\/acme\/main\.js:4:24 closes at 13:1, but 23 token\(s\) follow it \(first: name "setInterval" at 14:1\); its `}` must be the file's last token/);
  assert.doesNotMatch(out, /✓ FAITHFUL/);
});

test("--wrap: an empty wrapper fails, above the old body or below it", () => {
  const [comment, importFirst, importSecond, ...rest] = OLD_DAEMON.trimEnd().split("\n");
  const header = [`${comment} (moved)`, importFirst, importSecond.replace("./acme-parse.js", "../../acme-parse.js")];
  const args = ["--wrap", "main", "--baseline", "HEAD:daemon.js", "--source", "src/acme/main.js"];

  const above = run(fixtureRepo({ "src/acme/main.js": lines(...header, "export function main() {", "}", ...rest) }), ...args);
  assert.equal(above.status, 1, above.out);
  assert.match(above.out, /✗ NOT FAITHFUL: the wrapper opened at src\/acme\/main\.js:4:24 is empty \(it closes at 5:1\); it must enclose the rest of the file/);

  const below = run(fixtureRepo({ "src/acme/main.js": lines(...header, ...rest, "export function main() {}") }), ...args);
  assert.equal(below.status, 1, below.out);
  assert.match(below.out, /✗ NOT FAITHFUL: the wrapper opened at src\/acme\/main\.js:13:24 is empty \(it closes at 13:25\)/);
});

// Literals whose token value hides their source text: a BigInt's value
// prints like a number's, and a template chunk's cooked value is not what
// String.raw reads.
const OLD_COUNTER = lines(
  "// acme fixture counter: literals a token's value hides.",
  'import { format } from "node:util";',
  'import { acmeStore } from "./acme-store.js";',
  "",
  "const limit = 10n;",
  "const banner = String.raw`acme\\x41 ${acmeStore.name}`;",
  "console.log(format(banner, limit + 1n));",
);
const COUNTER_WRAP = { from: "./acme-store.js", specifier: "../../acme-store.js" };

function counterRun(body) {
  const repo = fixtureRepo({ "src/acme/counter.js": wrapped(body, COUNTER_WRAP) }, { "counter.js": OLD_COUNTER });
  return run(repo, "--wrap", "main", "--baseline", "HEAD:counter.js", "--source", "src/acme/counter.js");
}

test("--wrap: a BigInt and a String.raw escape compare by source text", () => {
  const faithful = counterRun(OLD_COUNTER);
  assert.equal(faithful.status, 0, faithful.out);
  assert.match(faithful.out, /above the wrapper {2}: 14 token\(s\), lines 2\.\.3 {2}\(still module top level\)/);

  const number = counterRun(OLD_COUNTER.replace("= 10n;", "= 10;"));
  assert.equal(number.status, 1, number.out);
  assert.match(number.out, /old {2}HEAD:counter\.js:5:15 {2}num "10n"\n {6}new {2}src\/acme\/counter\.js:6:15 {2}num "10"/);

  const raw = counterRun(OLD_COUNTER.replace("acme\\x41", "acmeA"));
  assert.equal(raw.status, 1, raw.out);
  assert.match(raw.out, /old {2}HEAD:counter\.js:6:27 {2}template "acme\\\\x41 "\n {6}new {2}src\/acme\/counter\.js:7:27 {2}template "acmeA "/);
});

test("--wrap needs --baseline <ref>:<path> and --source", () => {
  const repo = fixtureRepo({ "src/acme/main.js": wrapped() });
  const noBaseline = run(repo, "--wrap", "main", "--source", "src/acme/main.js");
  assert.equal(noBaseline.status, 1);
  assert.match(noBaseline.out, /--wrap needs --baseline <gitref>:<path>/);
  const noSource = run(repo, "--wrap", "main", "--baseline", "HEAD:daemon.js");
  assert.equal(noSource.status, 1);
  assert.match(noSource.out, /--wrap needs --source <path>/);
});

const SERVER_WRAP = { from: "./acme-store.js", specifier: "../../acme-store.js" };

test("--wrap main --routes: server.js wrapped into src/acme/main.js passes both; a changed handler fails both", () => {
  const repo = fixtureRepo({ "src/acme/main.js": wrapped(OLD_SERVER, SERVER_WRAP) });
  const args = ["--wrap", "main", "--routes", "--baseline", "HEAD:server.js", "--source", "src/acme/main.js"];
  const both = run(repo, ...args);
  assert.equal(both.status, 0, both.out);
  assert.match(both.out, /Wrap faithful check[\s\S]*✓ FAITHFUL[\s\S]*Route faithful check[\s\S]*old registrations {2}: 4[\s\S]*byte-identical {5}: 4[\s\S]*✓ FAITHFUL/);

  write(repo, { "src/acme/main.js": wrapped(OLD_SERVER.replace("status(201)", "status(202)"), SERVER_WRAP) });
  const broken = run(repo, ...args);
  assert.equal(broken.status, 1, broken.out);
  assert.match(broken.out, /✗ NOT FAITHFUL — first difference at token \d+ \(wrapper dropped\):\n {6}old {2}HEAD:server\.js:14:14 {2}num "201"/);
  assert.match(broken.out, /✗ CHANGED \(1\)[^\n]*\n {6}POST \/api\/acme\/widgets {3}old server\.js:12 {3}new src\/acme\/main\.js:13/);
});

// --- the function check is unchanged ---

test("the function check still runs by default and with --factories next to --routes", () => {
  const repo = fixtureRepo();
  const plain = run(repo, "--baseline", "HEAD:daemon.js", "--source", "daemon.js", "--tree", "acme-store.js");
  assert.equal(plain.status, 0, plain.out);
  assert.match(plain.out, /Faithful-move check {2}\(baseline: HEAD:daemon\.js\)\n {2}baseline functions : 1\n/);
  assert.doesNotMatch(plain.out, /Route faithful check/);

  write(repo, { "daemon.js": OLD_DAEMON.replace("ticks += 1", "ticks += 2") });
  const changed = run(repo, "--baseline", "HEAD:daemon.js", "--source", "daemon.js", "--tree", "acme-store.js");
  assert.equal(changed.status, 1, changed.out);
  assert.match(changed.out, /✗ CHANGED \(1\)[^\n]*\n {6}tick {3}\(daemon\.js\)/);

  const combined = run(repo, "--routes", "--factories", "register*", "--baseline", "HEAD:daemon.js", "--source", "daemon.js", "--tree", "acme-store.js");
  assert.equal(combined.status, 1, combined.out);
  assert.match(combined.out, /Faithful-move check[\s\S]*✗ CHANGED \(1\)[\s\S]*Route faithful check/);
});
