// Dtach residue (phase 4 increment 4.14, exit criterion 6): dtach hosting is
// gone, so every `dtach` identifier, string or template chunk left in server and
// plugin source must sit inside a declaration this allowlist names: the legacy
// liveness probe, the migration, the read-only marking and the leftovers that
// still recognise old state. A new occurrence elsewhere fails naming
// file:line:declaration; an entry that matches nothing fails as stale. Comments
// are not tokens, so they are not checked. Scans the root's *.js, config/, src/
// and plugins/ (.js only: plugin probes are .mjs), through scripts/source-globs.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parse } from "acorn";
import { ROOT, listFiles } from "../../scripts/source-globs.mjs";

const GLOBS = ["*.js", "config/**/*.js", "src/**/*.js", "plugins/**/*.js"];

// A declaration is named by its chain of enclosing named declarations, joined
// by "."; an entry's name matches that chain or a "."-suffix of it, and must
// pick out exactly one declaration in its file.
const ALLOWLIST = [
  // Where a legacy master named its socket; read only by the liveness check.
  { file: "config.js", name: "LEGACY_DTACH_SOCKET_DIR" },
  // The probe seam row, and the removed rows that warn on SCRIPTORIUM_DTACH /
  // SCRIPTORIUM_PTYHOST (a schema row is named by its key).
  { file: "config/schema.js", name: "ROWS.[test.dtachProbeDelayMs]" },
  { file: "config/schema.js", name: "ROWS.[removed.dtach]" },
  { file: "config/schema.js", name: "ROWS.[removed.ptyhost]" },
  // The residue matcher: a leftover dtach master is still found and reported.
  { file: "leak-monitor.js", name: "classifyForeignTerminalHosts.kind" },
  { file: "leak-monitor.js", name: "classifyForeignTerminalHosts.sock" },
  { file: "leak-monitor.js", name: "classifyForeignTerminalHosts.dir" },
  // A legacy entry's host is not one this server evicts a mirror for.
  { file: "src/server/terminals/mirror-budget.js", name: "writerBlocker" },
  // A legacy entry's master verdict decides whether its agent survived.
  { file: "agent-recovery.js", name: "restoredTerminalHostSurvived" },
  // terminal-host.js imports the socket dir and the pending close notice.
  { file: "terminal-host.js", name: "LEGACY_DTACH_SOCKET_DIR" },
  { file: "terminal-host.js", name: "LEGACY_DTACH_PENDING_NOTICE" },
  // The liveness probe: its seam, socket path, verdict and callers.
  { file: "terminal-host.js", name: "DTACH_PROBE_TEST_DELAY_MS" },
  { file: "terminal-host.js", name: "dtachSocketForId" },
  // ps attribution: a live legacy master's agent is still seen (never marked
  // exited or resumed twice); read-only, it spawns nothing.
  { file: "terminal-host.js", name: "sessionSocketPath" },
  { file: "terminal-host.js", name: "dtachMasterAlive" },
  { file: "terminal-host.js", name: "dtachMasterAlive.done" },
  { file: "terminal-host.js", name: "startDtachLivenessProbe" },
  // A view of a legacy entry waits for its verdict (inconclusive: logged, retried).
  { file: "terminal-host.js", name: "attachTerminalPty" },
  { file: "terminal-host.js", name: "attachLegacyAfterProbe.run" },
  { file: "terminal-host.js", name: "attachLegacyAfterProbe.run.alive" },
  // Alive: read-only. Dead: migrated to ptyhost (4.13).
  { file: "terminal-host.js", name: "markLegacyDtachReadOnly" },
  { file: "terminal-host.js", name: "migrateDeadDtachSession" },
  // A legacy entry whose verdict is not in yet is never closed.
  { file: "terminal-host.js", name: "closeTerminalSession" },
  // Restore: the legacy host mapping, the exited re-tag, the boot probe and the
  // release of the migration backup's boot bytes.
  { file: "terminal-host.js", name: "restoredSessionFromItem" },
  { file: "terminal-host.js", name: "restoreTerminalSessions" },
  // A session migrated this boot has no daemon to re-adopt.
  { file: "terminal-host.js", name: "restoredPtyhostSessions" },
  // The restore host mapping: a missing, null or "dtach" host is legacy.
  { file: "terminal-registry.js", name: "restoredHostKind" },
  // What a viewer and a close of a legacy entry are told.
  { file: "terminal-registry.js", name: "LEGACY_DTACH_NOTICE" },
  { file: "terminal-registry.js", name: "LEGACY_DTACH_PENDING_NOTICE" },
  { file: "terminal-registry.js", name: "readOnlyNotice" },
  // A migrated entry keeps migratedFrom "dtach".
  { file: "terminal-registry.js", name: "serializedTerminalSession.serialized" },
  // The migration's once-per-boot backup of terminals.json.
  { file: "terminal-registry.js", name: "dtachMigrationBackupTaken" },
  { file: "terminal-registry.js", name: "backupBeforeDtachMigration" },
  { file: "terminal-registry.js", name: "releaseDtachBootBytes" },
  { file: "terminal-registry.js", name: "createTerminalRegistry" },
  // A session's legacy fields: the probe, its verdict, migrated this boot.
  { file: "terminal-registry.js", name: "newSession.session" },
];

const isFunction = (node) => /^(FunctionExpression|ArrowFunctionExpression)$/.test(node?.type || "");
const keyName = (key) => (key?.type === "Identifier" ? key.name : typeof key?.value === "string" ? key.value : null);

// The name a node declares, or null: a named function declaration, a variable
// declarator, a method, a property whose value is a function, an import or
// export specifier's binding, and an object literal with a string `key`
// (a config/schema.js row: "[<key>]"), so one row is allowlisted, never ROWS.
function declaredName(node) {
  switch (node.type) {
    case "ObjectExpression": {
      const key = node.properties.find((p) => p.type === "Property" && keyName(p.key) === "key");
      return key?.value?.type === "Literal" && typeof key.value.value === "string" ? `[${key.value.value}]` : null;
    }
    case "FunctionDeclaration":
    case "ClassDeclaration":
      return node.id?.name ?? null;
    case "VariableDeclarator":
      return node.id.type === "Identifier" ? node.id.name : null;
    case "MethodDefinition":
      return keyName(node.key);
    case "Property":
    case "PropertyDefinition":
      return isFunction(node.value) ? keyName(node.key) : null;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return node.local.name;
    case "ExportSpecifier":
      return keyName(node.exported);
    default:
      return null;
  }
}

function tokenText(node) {
  if (node.type === "Identifier" || node.type === "PrivateIdentifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "Literal" && node.regex) return node.regex.pattern;
  if (node.type === "TemplateElement") return node.value.cooked ?? node.value.raw;
  return null;
}

// Every dtach token in `src` ({line, text, chain}) and every declaration chain.
function scanSource(src) {
  const ast = parse(src, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true });
  const hits = [];
  const declarations = new Set();
  const walk = (node, chain) => {
    const name = declaredName(node);
    const here = name ? [...chain, name] : chain;
    if (name) declarations.add(here.join("."));
    const text = tokenText(node);
    if (text !== null && /dtach/i.test(text)) hits.push({ line: node.loc.start.line, text, chain: here.join(".") || "<module>" });
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === "string") walk(child, here);
      }
    }
  };
  walk(ast, []);
  return { hits, declarations };
}

const matches = (chain, name) => chain === name || chain.endsWith(`.${name}`);

test("the scanner finds identifiers, strings, template chunks and regexes, not comments", () => {
  const { hits } = scanSource(
    "// a dtach comment\nfunction outer() {\n  const inner = () => dtachThing(\"legacy dtach\");\n  return `x ${1} DTACH y`;\n}\n" +
      "const re = /^dtach -A/;\nconst ROWS = [{ key: \"a.b\", doc: \"dtach\" }, { key: \"c\" }];\n",
  );
  assert.deepEqual(
    hits.map((h) => `${h.line}:${h.chain}:${h.text}`),
    ["3:outer.inner:dtachThing", "3:outer.inner:legacy dtach", "4:outer: DTACH y", "6:re:^dtach -A", "7:ROWS.[a.b]:dtach"],
  );
});

test("every dtach token in server and plugin source sits in an allowlisted declaration", () => {
  const files = listFiles(GLOBS).filter((file) => !/(^|\/)(node_modules|vendor)\//.test(file));
  assert.ok(files.includes("terminal-host.js") && files.includes("config/schema.js"), "the scan sees the source");
  const used = new Set();
  const outside = [];
  const ambiguous = [];
  for (const file of files) {
    const { hits, declarations } = scanSource(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const entries = ALLOWLIST.filter((entry) => entry.file === file);
    for (const entry of entries) {
      const picked = [...declarations].filter((chain) => matches(chain, entry.name));
      if (picked.length > 1) ambiguous.push(`${file}: ${entry.name} names ${picked.join(", ")}; qualify it`);
    }
    for (const hit of hits) {
      const entry = entries.find((e) => matches(hit.chain, e.name));
      if (entry) used.add(entry);
      else outside.push(`${file}:${hit.line}: ${hit.chain} (${JSON.stringify(hit.text.slice(0, 60))})`);
    }
  }
  assert.deepEqual(ambiguous, [], "an allowlist name must pick out one declaration");
  assert.deepEqual(outside, [], "dtach residue outside the allowlist: delete it, or allowlist its declaration with a reason");
  const stale = ALLOWLIST.filter((entry) => !used.has(entry)).map((entry) => `${entry.file}: ${entry.name}`);
  assert.deepEqual(stale, [], "allowlist entries that match no dtach token: remove them");
});
