#!/usr/bin/env node
// viewer-bin-fixture.mjs — regenerate the golden fixture for probe-viewer-bin.
//
// Run ONCE at the pre-move commit, against a `.viewer-bin` populated by booting
// the OLD server.js with a FIXED bin dir (so the bytes are reproducible):
//
//   env -u REPORT_VIEWER_CURSOR_PLUGIN -u REPORT_VIEWER_REAL_AGENT \
//       -u REPORT_VIEWER_REAL_CODEX -u REPORT_VIEWER_REAL_CLAUDE \
//       REPORT_VIEWER_ENV_FILES=/dev/null \
//       REPORT_VIEWER_BIN_DIR_OVERRIDE=/private/tmp/rv-viewer-bin-fixture/bin \
//       REPORT_VIEWER_STATE_DIR=$(mktemp -d) REPORT_VIEWER_REAL_AGENT=/opt/x/agent \
//       REPORT_VIEWER_CODEX_EFFORT=ultra REPORT_VIEWER_CODEX_LEGACY_OVERRIDES=1 \
//       PORT=<free> node server.js   # kill once the bin dir is populated
//   node scripts/viewer-bin-fixture.mjs   # (reads the same overrides from env)
//
// It reads every generated file, replaces the literal node execPath with the
// {{NODE}} placeholder (the only machine-specific value the renderer can't fix
// from binDir), and writes scripts/fixtures/viewer-bin/<relPath> plus
// viewer-bin.sha256 (relPath -> {sha256, mode}) and viewer-bin.inputs.json
// ({binDir, realAgent, locale, codexEffort, codexLegacyOverrides}: the owner's
// Codex options since phase 0 increment 0.7c). probe-viewer-bin renders
// viewer-bin.js against these inputs and proves byte identity.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const FIXTURE_DIR = path.join(HERE, "fixtures", "viewer-bin");
const SHA_FILE = path.join(HERE, "fixtures", "viewer-bin.sha256");
const INPUTS_FILE = path.join(HERE, "fixtures", "viewer-bin.inputs.json");

const binDir =
  process.env.REPORT_VIEWER_BIN_DIR_OVERRIDE ||
  "/private/tmp/rv-viewer-bin-fixture/bin";
const realAgent = process.env.REPORT_VIEWER_REAL_AGENT || "/opt/x/agent";
const locale = "en_US.UTF-8"; // TERMINAL_LOCALE
// Like binDir and realAgent, these fall back to the recipe's own values.
const codexEffort = process.env.REPORT_VIEWER_CODEX_EFFORT ?? "ultra";
const codexLegacyOverrides = (process.env.REPORT_VIEWER_CODEX_LEGACY_OVERRIDES ?? "1") === "1";
const NODE = process.execPath;

if (!fs.existsSync(binDir)) {
  console.error(`viewer-bin-fixture: bin dir not found: ${binDir}`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(abs));
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
fs.mkdirSync(FIXTURE_DIR, { recursive: true });

const manifest = {};
for (const abs of walk(binDir).sort()) {
  const relPath = path.relative(binDir, abs);
  const raw = fs.readFileSync(abs, "utf8");
  // Only the node execPath is un-derivable from binDir; template it.
  const text = raw.split(NODE).join("{{NODE}}");
  const mode = fs.statSync(abs).mode & 0o777;
  const target = path.join(FIXTURE_DIR, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  manifest[relPath] = {
    sha256: createHash("sha256").update(text).digest("hex"),
    mode,
  };
}

fs.writeFileSync(SHA_FILE, `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync(
  INPUTS_FILE,
  `${JSON.stringify({ binDir, realAgent, locale, codexEffort, codexLegacyOverrides }, null, 2)}\n`,
);

console.log(
  `viewer-bin-fixture: wrote ${Object.keys(manifest).length} files to ${path.relative(REPO, FIXTURE_DIR)}`,
);
console.log(`  sha256:  ${path.relative(REPO, SHA_FILE)}`);
console.log(`  inputs:  ${path.relative(REPO, INPUTS_FILE)}`);
