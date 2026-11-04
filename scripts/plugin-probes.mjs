#!/usr/bin/env node
// `node scripts/plugin-probes.mjs <unit|integration> [<plugin id> ...] [--root
// <dir>]` (phase 3 increment 3.3, docs/agents/plugins.md): the probes the
// plugins' manifests declare for one tier (`probes.unit` or
// `probes.integration`), one name per line on stdout and nothing else.
//
// A name has no `probe-` prefix: `acme` is plugins/<id>/probes/probe-acme.mjs,
// which scripts/probe-path.sh's probe_path finds. Names come in plugin order
// (order, then id), each once. With ids, only those plugins' probes (an id
// with no manifest is a usage error). scripts/probe-unit.sh validates and runs
// the `unit` list next to its core PROBES; scripts/probe-plugins-all.sh runs a
// plugin's own. Manifests only (scripts/plugins-index.mjs loadPlugins): no
// plugin server code runs.
//
// Exit 0 (an empty list prints nothing); 1 when a manifest cannot be loaded or
// declares a name that is not a probe name; 2 usage.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPlugins } from "./plugins-index.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: node scripts/plugin-probes.mjs <unit|integration> [<plugin id> ...] [--root <dir>]";
export const PROBE_TIERS = Object.freeze(["unit", "integration"]);
// plugin-host.js's probe-name grammar (validateManifest), a subset of what the
// runners accept.
const PROBE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function parseArgs(argv) {
  const opts = { tier: null, ids: [], root: CHECKOUT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root" && i + 1 < argv.length && argv[i + 1]) {
      i += 1;
      opts.root = path.resolve(argv[i]);
    } else if (arg.startsWith("-")) {
      return null;
    } else if (!opts.tier) {
      if (!PROBE_TIERS.includes(arg)) return null;
      opts.tier = arg;
    } else {
      opts.ids.push(arg);
    }
  }
  return opts.tier ? opts : null;
}

// The tier's names over `plugins` (loadPlugins' list), in order, each once.
// Throws on a name that is not a probe name.
export function probeNames(plugins, tier) {
  const out = [];
  for (const plugin of plugins) {
    const names = plugin.manifest?.probes?.[tier];
    if (names === undefined) continue;
    if (!Array.isArray(names)) throw new Error(`plugins/${plugin.id}: probes.${tier} must be an array of probe names`);
    for (const name of names) {
      if (typeof name !== "string" || !PROBE_NAME_RE.test(name)) {
        throw new Error(`plugins/${plugin.id}: probes.${tier} has ${JSON.stringify(name)}, not a probe name (lowercase, no probe- prefix)`);
      }
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const plugins = await loadPlugins(opts.root);
  const unknown = opts.ids.filter((id) => !plugins.some((plugin) => plugin.id === id));
  if (unknown.length) {
    process.stderr.write(`plugin-probes: no plugin ${unknown.join(", ")} (plugins: ${plugins.map((p) => p.id).join(", ") || "none"})\n`);
    return 2;
  }
  const chosen = opts.ids.length ? plugins.filter((plugin) => opts.ids.includes(plugin.id)) : plugins;
  const names = probeNames(chosen, opts.tier);
  if (names.length) process.stdout.write(`${names.join("\n")}\n`);
  return 0;
}

function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`plugin-probes: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
