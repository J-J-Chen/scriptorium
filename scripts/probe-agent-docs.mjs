// scripts/probe-agent-docs.mjs — pure probe: the agent guide stays readable by every agent.
// The root CLAUDE.md is the always-loaded core; subsystem detail lives in docs/agents/*.md
// (and public/js/CLAUDE.md, which Claude Code loads when it reads files there).
// AGENTS.md is a symlink to CLAUDE.md, and Codex reads only the first
// `project_doc_max_bytes` (32 KiB by default) of it: before 2026-10-07 the file was
// 152 KB and Codex never saw the hard rules, the gate table or the git rules.
// The root is capped at ROOT_BUDGET, half of Codex's budget: at 31 KB it had 1.8 KB left,
// and every feature used to append a module entry plus a gate row to it. Detail and gate
// rows live only in the topic docs, each capped at TOPIC_DOC_LIMIT so one stays readable
// in a single Read.
// Pins: those caps, AGENTS.md is still the symlink, every relative link, #anchor and named
// guide path resolves, every docs/agents doc is routed from the root, and every server
// module (root *.js and src/**/*.js, from source-globs.mjs) is named (or globbed) in the
// root's "Where things live" table AND in some topic guide's "## Verification gates"
// table, so a new module gets routed and gated. A module under src/server/<area>/ is
// routed by its directory token (phase 4 increment 4.1); config/ belongs to config.js's
// row and the relay Worker to slack-relay.md. A plugin's server side (plugins/index.js,
// plugins/*/manifest.js, plugins/*/server/**) is routed and gated the same way, by a
// glob row under plugins/ (`plugins/**`, phase 3 increment 3.3); with no plugins/
// directory there is none. A plugin whose manifest says `events: true` publishes from
// some server module, and a gate row covering that module names probe-events-socket
// (5.19's review: no Slack row did, so deleting the slack publish passed every gate).
// An install's runbook (phase 1 increment 1.11): the generic CLAUDE.md carries the
// CLAUDE.local.md pointer line; where CLAUDE.local.md exists it fits LOCAL_BUDGET, its
// links resolve, both overlay files are export-ignored, and AGENTS.override.md is exactly
// the generated CLAUDE.md + CLAUDE.local.md (scripts/agent-docs-overlay.mjs) within
// Codex's budget. Without it (a published snapshot) there is no override.
// Run: node scripts/probe-agent-docs.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";
import { LOCAL_BUDGET, LOCAL_FILE, LOCAL_POINTER, OVERRIDE_FILE, overlayState, overlayText } from "./agent-docs-overlay.mjs";

export const SCANNED_GLOBS = Object.freeze(SERVER_GLOBS.filter((glob) => glob === "*.js" || glob.startsWith("src/")));
export const scannedFiles = ({ cwd } = {}) => listFiles(SCANNED_GLOBS, { cwd });
// The plugins' server modules (phase 3 increment 3.3), routed by a plugins/ glob row.
export const PLUGIN_GLOBS = Object.freeze(SERVER_GLOBS.filter((glob) => glob.startsWith("plugins/")));
export const pluginFiles = ({ cwd } = {}) => listFiles(PLUGIN_GLOBS, { cwd });

export const CODEX_DOC_LIMIT = 32768;
export const ROOT_BUDGET = 16 * 1024;
export const TOPIC_DOC_LIMIT = 48 * 1024;

// `{a,b}` braces (one level) and `*` globs, matched against a bare file name.
export function globToRegExp(glob) {
  const brace = /\{([^{}]*)\}/.exec(glob);
  if (brace) {
    const alts = brace[1].split(",").map((alt) => glob.slice(0, brace.index) + alt + glob.slice(brace.index + brace[0].length));
    return new RegExp(`^(?:${alts.map((a) => globToRegExp(a).source.slice(1, -1)).join("|")})$`);
  }
  const body = glob.split("*").map((part) => part.replace(/[.+?^$()|[\]\\]/g, "\\$&")).join("[^/]*");
  return new RegExp(`^${body}$`);
}

export function backtickTokens(markdown) {
  return [...markdown.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
}

function linkTargets(markdown) {
  return [...markdown.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)].map((m) => m[1])
    .filter((t) => !/^[a-z][a-z0-9+.-]*:/i.test(t));
}

// Relative link targets of `[text](target)`, without anchors; external schemes skipped.
export function relativeLinks(markdown) {
  return linkTargets(markdown).map((t) => t.split("#")[0]).filter(Boolean);
}

// `[text](file.md#anchor)` and `[text](#anchor)` as { file ("" = same doc), anchor }.
export function anchorLinks(markdown) {
  return linkTargets(markdown).filter((t) => t.includes("#"))
    .map((t) => ({ file: t.slice(0, t.indexOf("#")), anchor: t.slice(t.indexOf("#") + 1) }));
}

// GitHub's heading anchors: lowercase, punctuation dropped (hyphens and underscores
// kept), spaces become hyphens; a repeated heading's Nth repeat is `<slug>-N`.
// Fenced code is skipped.
export function headingSlugs(markdown) {
  const body = markdown.replace(/^```[\s\S]*?^```/gm, "");
  const seen = new Map();
  return new Set([...body.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((m) => {
    const slug = m[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    return n ? `${slug}-${n}` : slug;
  }));
}

// The body of a "## <title>" section, up to the next "## " heading.
export function section(markdown, title) {
  const start = markdown.indexOf(`\n## ${title}`);
  if (start < 0) return "";
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end < 0 ? undefined : end);
}

// A routing token is a bare name or a glob with a literal prefix: a lone `*.js` (the gate
// table's "any root `*.js`") would route every module and make this check vacuous.
// The "Where things live" section of the root guide: the routing table, not a mere mention.
export function routingSection(markdown) {
  return section(markdown, "Where things live");
}

// Under src/ a token is a repo path: an area directory `src/server/<area>/` (braces
// allowed: `src/server/{core,http}/`) routes every module below it, and a path without
// the trailing slash names files. A bare name or glob only ever routes a root module.
const AREA_DIR = /^src\/server\/[\w{},.-]+\/$/;
export function rootModuleCovered(file, tokens) {
  return tokens.some((t) => {
    if (/\s/.test(t)) return false;
    if (AREA_DIR.test(t)) {
      const parts = file.split("/");
      return parts.length > 3 && globToRegExp(t.slice(0, -1)).test(parts.slice(0, 3).join("/"));
    }
    if (t.startsWith("src/")) return !t.endsWith("/") && globToRegExp(t).test(file);
    return !t.includes("/") && !/^[*{]/.test(t) && globToRegExp(t).test(file);
  });
}

// A plugins/ token is a repo-path glob: `**` spans directories (`**/` none too), `*`
// stays inside one segment, `{a,b}` braces as above, and a trailing slash routes the
// whole directory (`plugins/linear/`). Only a token under plugins/ routes a plugin
// module, so a bare name, a core area or a lone `**` routes none.
export function pluginGlobToRegExp(glob) {
  const brace = /\{([^{}]*)\}/.exec(glob);
  if (brace) {
    const alts = brace[1].split(",").map((alt) => glob.slice(0, brace.index) + alt + glob.slice(brace.index + brace[0].length));
    return new RegExp(`^(?:${alts.map((a) => pluginGlobToRegExp(a).source.slice(1, -1)).join("|")})$`);
  }
  // \0 stands for each `**` while the parts between them are escaped.
  const body = (glob.endsWith("/") ? `${glob}**` : glob).split("**").map((part) =>
    part.replace(/[.+?^$()|[\]\\]/g, "\\$&").split("*").join("[^/]*")).join("\0");
  return new RegExp(`^${body.replace(/\0\//g, "(?:.*/)?").replace(/\0/g, ".*")}$`);
}

export function pluginModuleCovered(file, tokens) {
  return tokens.some((t) => !/\s/.test(t) && t.startsWith("plugins/") && pluginGlobToRegExp(t).test(file));
}

// A core module by its name or area directory, a plugin module by its plugins/ glob.
export const moduleCovered = (file, tokens) => rootModuleCovered(file, tokens) || pluginModuleCovered(file, tokens);

// A "## Verification gates" table's rows as [touched, gate] cells (`\|` stays in its cell).
export const gateRows = (markdown) => section(markdown, "Verification gates").split("\n")
  .filter((l) => l.startsWith("|")).map((l) => l.split(/(?<!\\)\|/).slice(1, 3).map((cell) => cell ?? ""));
// A plugin module that publishes its events-socket topic (5.19, `ctx.events.publish`), and
// a manifest that declares one. Only probe-events-socket sees the real publish: the Slack
// probes fake their frames in the page and the SSE route still answers without it, so
// deleting the publish passed every gate the 5.19 Slack rows named (its review).
export const PUBLISHES_EVENTS = /\bevents\??\.publish\(/;
export const DECLARES_EVENTS = /^\s*events:\s*true\b/m;
export const eventsGated = (file, rows) =>
  rows.some(([touched, gate]) => moduleCovered(file, backtickTokens(touched)) && /\bprobe-events-socket\b/.test(gate));

function selfTests() {
  check("fixture: a brace glob matches each alternative",
    ["slack-search-model.js", "slack-search-routes.js"].every((f) => globToRegExp("slack-search-{model,history,service,routes}.js").test(f))
    && !globToRegExp("slack-search-{model,history}.js").test("slack-search-service.js"));
  check("fixture: a star glob stays inside one path segment",
    globToRegExp("pr-review-*.js").test("pr-review-store.js") && !globToRegExp("*.js").test("public/app.js"));
  check("fixture: a dot is literal", !globToRegExp("server.js").test("serverxjs"));
  check("fixture: links drop anchors and skip external schemes",
    JSON.stringify(relativeLinks("[a](docs/x.md#y) [b](https://e.com) [c](../../CLAUDE.md)")) === JSON.stringify(["docs/x.md", "../../CLAUDE.md"]));
  check("fixture: a module named only inside a path or a command is not routed",
    !rootModuleCovered("server.js", ["public/server.js", "node server.js --import-check"])
    && rootModuleCovered("server.js", ["server.js"]));
  check("fixture: a prefix-less glob routes nothing", !rootModuleCovered("zzz-new.js", ["*.js", "{a,b}*.js"]));
  check("fixture: an area directory routes every module below it, braces included",
    rootModuleCovered("src/server/core/kit.js", ["src/server/core/"])
    && rootModuleCovered("src/server/http/routes/table.js", ["src/server/{core,http}/"])
    && !rootModuleCovered("src/server/slack/kit.js", ["src/server/{core,http}/"])
    && !rootModuleCovered("src/server/core.js", ["src/server/core/"]));
  check("fixture: under src/ only a path routes; the placeholder and bare names route nothing",
    rootModuleCovered("src/server/core/kit.js", ["src/server/core/k*.js"])
    && !rootModuleCovered("src/server/core/kit.js", ["src/server/<area>/", "kit.js", "src/", "src/server/"])
    && !rootModuleCovered("kit.js", ["src/server/core/"]));
  check("fixture: anchors are split from their file",
    JSON.stringify(anchorLinks("[a](x.md#y-z) [b](#q) [c](x.md) [d](https://e.com/#f)"))
      === JSON.stringify([{ file: "x.md", anchor: "y-z" }, { file: "", anchor: "q" }]));
  check("fixture: a repeated heading's second anchor is <slug>-1",
    [...headingSlugs("## Dup\n## Dup\n## Dup\n")].join(" ") === "dup dup-1 dup-2");
  const slugs = headingSlugs("# Run / iterate\n## Verification gates (full detail)\n```\n# not a heading\n```\n### A `b.js` c_d\n");
  check("fixture: heading slugs follow GitHub",
    slugs.has("run--iterate") && slugs.has("verification-gates-full-detail") && slugs.has("a-bjs-c_d")
      && !slugs.has("not-a-heading") && !slugs.has("verification-gates"));
  const overlay = overlayText("# Root\n", "# Local\n");
  check("fixture: the override is a generated header, then CLAUDE.md, then CLAUDE.local.md",
    overlay.startsWith("<!-- GENERATED") && overlay.indexOf("# Root\n") < overlay.indexOf("# Local\n")
      && overlay.endsWith("# Local\n") && overlayText("# Root", "# Local\n") === overlay);
  check("fixture: a plugins/ glob row routes the plugin modules below it",
    moduleCovered("plugins/linear/server/linear-api.js", ["plugins/**"]) && moduleCovered("plugins/index.js", ["plugins/**"])
    && moduleCovered("plugins/linear/manifest.js", ["plugins/linear/**"]) && moduleCovered("plugins/linear/server/a/b.js", ["plugins/linear/"])
    && moduleCovered("plugins/slack/server/a/b.js", ["plugins/{slack,linear}/server/**"])
    && moduleCovered("plugins/linear/server/x.js", ["plugins/*/server/*.js"]) && moduleCovered("plugins/linear/server/x.js", ["plugins/**/x.js"]));
  check("fixture: a plugin module is not routed by another plugin, a deeper path, a bare name, a core token or the placeholder",
    !moduleCovered("plugins/linear/server/x.js", ["plugins/slack/**", "x.js", "*.js", "**", "linear/**", "src/server/linear/",
      "plugins/<id>/**", "plugins/linear", "public/plugins/**", "`plugins/**` and more"])
    && !moduleCovered("plugins/linear/server/sub/x.js", ["plugins/*/server/*.js"]) && !moduleCovered("plugins/index.json", ["plugins/*.js"])
    && !moduleCovered("plugin-host.js", ["plugins/**"]) && !moduleCovered("src/server/core/kit.js", ["plugins/**"]));
  {
    const fixture = fs.realpathSync(tmpDir("agent-docs"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: fixture });
      for (const file of ["plugins/index.js", "plugins/zz/manifest.js", "plugins/zz/server/index.js", "plugins/zz/server/lib/x.js",
        "plugins/zz/client/index.js", "plugins/zz/probes/probe-zz.mjs", "server.js"]) {
        fs.mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
        fs.writeFileSync(path.join(fixture, file), "");
      }
      const found = pluginFiles({ cwd: fixture });
      check("fixture: a checkout's plugin modules are its plugins' server side (index, manifests, server/**), never client or probes",
        JSON.stringify(found) === JSON.stringify(["plugins/index.js", "plugins/zz/manifest.js", "plugins/zz/server/index.js", "plugins/zz/server/lib/x.js"])
        && JSON.stringify(scannedFiles({ cwd: fixture })) === JSON.stringify(["server.js"]), found.join(", "));
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }
  const doc = "# T\n\n## Where things live\n| `a.js` |\n\n## Gates\n| `b.js` |\n";
  check("fixture: only the routing section routes a module",
    routingSection(doc).includes("`a.js`") && !routingSection(doc).includes("`b.js`"));
  const gates = "# T\n\n## Verification gates\n\n| touched | gate | cost |\n|---|---|---|\n"
    + "| `plugins/zz/**` | `npm run probe:zz` + `probe-events-socket` (the `zz` topic) | ~1s |\n"
    + "| ↳ the `a \\| b` wiring in `plugins/yy/**` | `probe-yy` | ~1s |\n\n## Next\n\n| `plugins/yy/**` | `probe-events-socket` |\n";
  const rows = gateRows(gates);
  check("fixture: gate rows are [touched, gate] pairs of the gates section only, an escaped pipe kept in its cell",
    rows.length === 4 && rows[3][0].includes("a \\| b") && rows[3][1].trim() === "`probe-yy`");
  check("fixture: a publisher is events-gated only by a row that covers it AND names probe-events-socket in its gate",
    eventsGated("plugins/zz/server/index.js", rows) && !eventsGated("plugins/yy/server/index.js", rows)
    && !eventsGated("plugins/yy/server/index.js", [["`plugins/zz/**`", "`probe-events-socket`"]])
    && !eventsGated("plugins/zz/server/index.js", [["`plugins/zz/**`", "`npm run probe:zz`"], ["probe-events-socket", ""]]));
  check("fixture: the publish and manifest scans see both spellings and nothing near them",
    PUBLISHES_EVENTS.test("  ctx.events.publish(\"slack\", data);") && PUBLISHES_EVENTS.test("events?.publish(\"requests\", data)")
    && !PUBLISHES_EVENTS.test("// ctx.events.publish's way") && !PUBLISHES_EVENTS.test("slackEvents.publish(x)")
    && DECLARES_EVENTS.test("export default {\n  id: \"zz\",\n  events: true,\n}") && !DECLARES_EVENTS.test("  events: false,\n  // events: true is not set"));
}

export function runProbe(rootDir) {
  selfTests();
  const rootGuide = path.join(rootDir, "CLAUDE.md");
  const root = fs.readFileSync(rootGuide, "utf8");
  const bytes = Buffer.byteLength(root, "utf8");
  check(`CLAUDE.md fits its ${ROOT_BUDGET}-byte budget (Codex reads ${CODEX_DOC_LIMIT})`, bytes <= ROOT_BUDGET,
    bytes <= ROOT_BUDGET ? `${bytes} bytes (${ROOT_BUDGET - bytes} to spare)`
      : `${bytes} bytes; move detail into the topic doc, not the root`);

  const agents = path.join(rootDir, "AGENTS.md");
  const isLink = fs.existsSync(agents) && fs.lstatSync(agents).isSymbolicLink();
  check("AGENTS.md is a symlink to CLAUDE.md", isLink && fs.readlinkSync(agents) === "CLAUDE.md",
    isLink ? `-> ${fs.readlinkSync(agents)}` : "not a symlink");

  const firstLine = root.split("\n").slice(1).find((line) => line.trim()) ?? "";
  check("CLAUDE.md's first line under its title points at CLAUDE.local.md", firstLine === LOCAL_POINTER, firstLine);
  const localGuide = path.join(rootDir, LOCAL_FILE);
  const { expected, actual } = overlayState(rootDir);
  if (expected === null) {
    check(`no ${LOCAL_FILE}: no ${OVERRIDE_FILE} either`, actual === null,
      actual === null ? "" : `${OVERRIDE_FILE} without ${LOCAL_FILE}: node scripts/agent-docs-overlay.mjs --write removes it`);
  } else {
    const localBytes = fs.statSync(localGuide).size;
    check(`${LOCAL_FILE} fits ${LOCAL_BUDGET} bytes`, localBytes <= LOCAL_BUDGET, `${localBytes} bytes`);
    check(`${OVERRIDE_FILE} is the generated CLAUDE.md + ${LOCAL_FILE}`, actual === expected,
      actual === expected ? "" : "stale or missing: node scripts/agent-docs-overlay.mjs --write");
    const overrideBytes = Buffer.byteLength(expected, "utf8");
    check(`${OVERRIDE_FILE} fits Codex's ${CODEX_DOC_LIMIT} bytes`, overrideBytes <= CODEX_DOC_LIMIT, `${overrideBytes} bytes`);
    // git's own view (later lines, info/attributes), so a negating line cannot pass.
    let attributes = "";
    try {
      attributes = execFileSync("git", ["check-attr", "export-ignore", "--", LOCAL_FILE, OVERRIDE_FILE],
        { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {}
    const ignored = (name) => attributes.split("\n").includes(`${name}: export-ignore: set`);
    check("both overlay files are export-ignored (git check-attr)", ignored(LOCAL_FILE) && ignored(OVERRIDE_FILE),
      attributes.trim().replaceAll("\n", "; "));
  }

  const topicDir = path.join(rootDir, "docs", "agents");
  const topicDocs = fs.existsSync(topicDir) ? fs.readdirSync(topicDir).filter((f) => f.endsWith(".md")).sort() : [];
  const guides = [rootGuide, localGuide, path.join(rootDir, "public", "js", "CLAUDE.md"), ...topicDocs.map((f) => path.join(topicDir, f))]
    .filter((p) => fs.existsSync(p));
  const text = new Map(guides.map((g) => [g, fs.readFileSync(g, "utf8")]));
  for (const guide of guides) {
    const rel = path.relative(rootDir, guide);
    const markdown = text.get(guide);
    const broken = relativeLinks(markdown).filter((t) => !fs.existsSync(path.resolve(path.dirname(guide), t)));
    check(`${rel}: every relative link resolves`, broken.length === 0, broken.join(", "));
    const badAnchors = anchorLinks(markdown).filter(({ file, anchor }) => {
      const target = file ? path.resolve(path.dirname(guide), file) : guide;
      if (!target.endsWith(".md") || !fs.existsSync(target)) return false;
      return !headingSlugs(text.get(target) ?? fs.readFileSync(target, "utf8")).has(anchor);
    });
    check(`${rel}: every #anchor names a heading`, badAnchors.length === 0,
      badAnchors.map(({ file, anchor }) => `${file}#${anchor}`).join(", "));
    if (guide !== rootGuide && guide !== localGuide) {
      const size = Buffer.byteLength(markdown, "utf8");
      check(`${rel} fits ${TOPIC_DOC_LIMIT} bytes`, size <= TOPIC_DOC_LIMIT,
        size <= TOPIC_DOC_LIMIT ? `${size} bytes` : `${size} bytes; split it into two topic docs`);
    }
  }

  const tokens = backtickTokens(root);
  const named = tokens.filter((t) => /^(docs\/agents\/[\w.-]+\.md|public\/js\/CLAUDE\.md)$/.test(t));
  const missing = named.filter((t) => !fs.existsSync(path.join(rootDir, t)));
  check("every guide path the root names exists", missing.length === 0, missing.join(", "));

  const routed = new Set([...named, ...relativeLinks(root)].map((t) => path.normalize(t)));
  const orphans = topicDocs.filter((f) => !routed.has(path.join("docs", "agents", f)));
  check("every docs/agents doc is routed from the root", orphans.length === 0, orphans.join(", "));

  const routing = routingSection(root);
  check("CLAUDE.md has a \"## Where things live\" section", routing.length > 0);
  const routingTokens = backtickTokens(routing);
  const modules = [...scannedFiles({ cwd: rootDir }), ...pluginFiles({ cwd: rootDir })];
  const unrouted = modules.filter((f) => !moduleCovered(f, routingTokens));
  check(`every server module is routed in "Where things live" (${modules.length})`, unrouted.length === 0,
    unrouted.length ? `${unrouted.join(", ")} — add it to "Where things live"` : "");

  // Module gate rows live only in topic docs, and only a row's "touched" cell counts: the
  // root's shared table naming a module would be the old root's growth path again.
  const firstCells = (md) => section(md, "Verification gates").split("\n")
    .filter((l) => l.startsWith("|")).map((l) => l.split("|")[1] ?? "");
  // Not CLAUDE.local.md: it is export-ignored, so a row there would vanish from a snapshot.
  const gateTokens = guides.filter((g) => g !== rootGuide && g !== localGuide)
    .flatMap((g) => firstCells(text.get(g)).flatMap(backtickTokens));
  check('CLAUDE.md has a "## Verification gates" section', section(root, "Verification gates").length > 0);
  const rootGated = modules.filter((f) => moduleCovered(f, backtickTokens(section(root, "Verification gates"))));
  check("the root's shared gate table names no server module", rootGated.length === 0,
    rootGated.length ? `${rootGated.join(", ")} — move its row to the owning topic doc` : "");
  const ungated = modules.filter((f) => !moduleCovered(f, gateTokens));
  check(`every server module has a row in a "## Verification gates" table (${modules.length})`, ungated.length === 0,
    ungated.length ? `${ungated.join(", ")} — add its row to the owning topic doc's gate table` : "");

  // 5.19: each plugin with a push topic publishes it from some server module, and a gate
  // row covering that module names probe-events-socket.
  const rows = guides.filter((g) => g !== rootGuide && g !== localGuide).flatMap((g) => gateRows(text.get(g)));
  const plugins = pluginFiles({ cwd: rootDir });
  const source = (f) => fs.readFileSync(path.join(rootDir, f), "utf8");
  const publishers = plugins.filter((f) => /^plugins\/[^/]+\/server\//.test(f) && PUBLISHES_EVENTS.test(source(f)));
  const silent = plugins.filter((f) => /^plugins\/[^/]+\/manifest\.js$/.test(f) && DECLARES_EVENTS.test(source(f)))
    .map((f) => path.posix.dirname(f)).filter((dir) => !publishers.some((p) => p.startsWith(`${dir}/server/`)));
  const unpinned = publishers.filter((f) => !eventsGated(f, rows));
  check(`every events-socket publisher is gated by probe-events-socket (${publishers.join(", ")})`,
    silent.length === 0 && unpinned.length === 0,
    [silent.length ? `${silent.join(", ")}: manifest events: true, but no server module calls events.publish(` : "",
      unpinned.length ? `${unpinned.join(", ")} — add probe-events-socket to a gate row covering it` : ""].filter(Boolean).join("; "));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runProbe(process.cwd());
  finish("probe-agent-docs");
}
