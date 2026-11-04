// scripts/fixtures/legacy-process-env.mjs — the process.env a config.js import
// left behind before phase 2 increment 2.12 deleted the alias fold and the
// env-file fill. probe-config-schema's migration-evidence sections ((k), (l),
// (o), (p)) evaluate each pre-migration expression over it, so a site moved off
// process.env still compares against what that expression read then. Call it
// only after config.js has loaded, with config.js's module namespace.
import { rawEnv } from "../../config/env.js";
import { rowSpellings } from "../../config/load.js";
import { SCHEMA } from "../../config/schema.js";
import { credentialSpellings } from "../../config/secrets.js";

const CANONICAL = "SCRIPTORIUM_";
const LEGACY = "REPORT_VIEWER_";
const internalOf = (name) =>
  (name.startsWith(CANONICAL) && name.length > CANONICAL.length ? LEGACY + name.slice(CANONICAL.length) : name);

// config.js's old foldEnvAliases, less its conflict checks (the arms set no
// conflicting pair): each SCRIPTORIUM_X lands on REPORT_VIEWER_X, where it
// wins, and leaves.
export function foldAliases(env) {
  const out = { ...env };
  for (const [name, value] of Object.entries(env)) {
    const internal = internalOf(name);
    if (internal === name) continue;
    if (value != null) out[internal] = value;
    delete out[name];
  }
  return out;
}

// The old process.env: the launched env (rawEnv(): no credential) folded, the
// instance keys dropped, then each env-file value the old fill took: a name
// still unset, never a credential or an instance key, of a row open to env
// files in this mode, and not one the loader found invalid.
export function legacyProcessEnv(c) {
  const env = foldAliases(rawEnv());
  for (const key of Object.keys(c.INSTANCE_ENV)) delete env[LEGACY + key];
  const file = {};
  c.loadLocalEnvFiles(c.ENV_FILES, file, { warn() {} });
  const refused = new Set([
    ...credentialSpellings(SCHEMA),
    ...SCHEMA.filter((row) => !row.wire && !row.removed &&
      (!row.sources.includes("file") || (Array.isArray(row.fileModes) && !row.fileModes.includes(c.INSTANCE_MODE))))
      .flatMap(rowSpellings),
    // The loader's own diagnostics only (FILE_REFUSED read RESOLVED.diagnostics):
    // CONFIG_DIAGNOSTICS also carries terminal.passEnv's skipped-name entries.
    ...c.CONFIG_DIAGNOSTICS.filter((d) => d.key !== "terminal.passEnv" && d.source === "file" && d.code === "invalid" && d.env)
      .map((d) => internalOf(d.env)),
    ...Object.keys(c.INSTANCE_ENV).flatMap((key) => [LEGACY + key, CANONICAL + key]),
  ]);
  for (const [name, value] of Object.entries(file)) {
    if (env[name] == null && !refused.has(name)) env[name] = value;
  }
  return env;
}
