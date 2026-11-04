// The pure config loader (phase 2 increment 2.3a): resolves every config/schema.js
// row from the process env, the env-file layer and settings.json into one frozen
// set of typed values, the layer each came from, and diagnostics that name keys,
// never values (they reach launchd's log and a system card).
//
//   resolveConfig({processEnv, fileEnv, settings, schema, mode, preset})
//     -> {values, sources, spellings, diagnostics}
//   (spellings: key -> {name, empty} for a row an env layer set: the spelling
//   that won, and whether it was set but empty; preset: the budget preset,
//   below)
//
// Import-free and pure: no fs, no process.env, no console. config.js resolves
// the server's config through it (2.3b), and scripts/config-gen.mjs prechecks
// an env file and a plist with the same rules.
//
// Precedence per row: process > file > settings > default.
// - A layer counts only if the row's `sources` lists it; the file layer also
//   needs `mode` in the row's `fileModes` (absent = every mode). A file value
//   the row refuses is a `file-forbidden` diagnostic and is otherwise ignored.
// - Within a layer the spellings are tried canonical first: `env`, then each
//   alias, each prefixed name in both its SCRIPTORIUM_ and REPORT_VIEWER_ forms
//   (phase 1 1.1's rule: SCRIPTORIUM_X is accepted for every REPORT_VIEWER_X).
//   Two set spellings that differ are a `conflict`: on an isolation row it
//   throws (fail closed, naming both spellings), elsewhere the first one wins.
// - Values are trimmed. An empty value blocks the lower layers: a non-secret row
//   resolves to its default (source = that layer: "an already-set value, even
//   "", wins"), or with `emptyMeans: "value"` to the type's empty value ("", []
//   or a number's 0); a secret row is suppressed (value undefined, source
//   "none"). With `emptyMeans: "unset"` an empty spelling counts as unset: the
//   next spelling, then the next layer, is tried (the agent binary overrides).
// - A file value the row refuses is reported whatever the process env holds.
// - A value the row's type refuses is `invalid` and resolves to the default;
//   one outside min..max is `clamped`.
// - The budget preset (phase 5 increment 5.13, decision D16): a row may carry a
//   `legacyDefault`, its default under the `legacy` preset (an install from
//   before 5.13 keeps its old budget), where `default` is a new install's.
//   The preset picks which default a row resolves to wherever it falls back to
//   one; precedence is unchanged. config/budgets.js resolves the preset;
//   absent, it is `default`.

export const CANONICAL_PREFIX = "SCRIPTORIUM_";
export const LEGACY_PREFIX = "REPORT_VIEWER_";

export const ROW_TYPES = Object.freeze(["bool", "int", "ms", "bytes", "pct", "string", "path", "url", "enum", "list", "secret"]);
export const ROW_SCOPES = Object.freeze(["user", "integration", "tuning", "internal", "test"]);
export const ROW_SOURCES = Object.freeze(["process", "file", "settings"]);
export const INSTANCE_MODES = Object.freeze(["primary", "dev", "probe"]);
// What a whole-number 0 means on a numeric row: the default (today's `Number(x)
// || d`), the literal value (then min..max applies), or "no bound" (0 is kept
// and skips min..max).
export const ZERO_MEANS = Object.freeze(["default", "value", "unbounded"]);
export const NUMERIC_TYPES = Object.freeze(["int", "ms", "bytes", "pct"]);
// What a set-but-empty value means on a non-secret row: the default (absent); the
// type's own empty value, for the few rows where "" means "none" or 0 today; or
// unset, for the rows that skip an empty spelling today.
export const EMPTY_MEANS = Object.freeze(["default", "value", "unset"]);
const EMPTY_VALUE_TYPES = Object.freeze(["string", "path", "list", "int", "ms", "bytes", "pct"]);
// The budget presets (5.13): `default` (a new install) and `legacy` (one from
// before 5.13: each row's legacyDefault, where it has one).
export const BUDGET_PRESETS = Object.freeze(["default", "legacy"]);
export const DIAGNOSTIC_CODES = Object.freeze([
  "invalid", "clamped", "unknown", "deprecated-alias", "conflict", "removed", "file-forbidden",
]);

// One boolean grammar for every bool row, case-insensitive.
const BOOL_TRUE = new Set(["1", "true", "on", "yes"]);
const BOOL_FALSE = new Set(["0", "false", "off", "no"]);
const WHOLE_NUMBER = /^-?\d+$/;
const DECIMAL_NUMBER = /^-?\d+(?:\.\d+)?$/;

// The other prefix form of a prefixed name ("SCRIPTORIUM_X" <-> "REPORT_VIEWER_X"),
// or null for an unprefixed name. A bare prefix is an ordinary name.
export function prefixTwin(name) {
  for (const [from, to] of [[CANONICAL_PREFIX, LEGACY_PREFIX], [LEGACY_PREFIX, CANONICAL_PREFIX]]) {
    if (name.startsWith(from) && name.length > from.length) return to + name.slice(from.length);
  }
  return null;
}

export function isPrefixedName(name) {
  return prefixTwin(name) !== null;
}

// Every name an input row is read under, in precedence order: `env`, then each
// alias in its listed order, a REPORT_VIEWER_ alias preceded by its implied
// SCRIPTORIUM_ form (and a SCRIPTORIUM_ alias followed by its REPORT_VIEWER_
// form), then env's own legacy twin if no alias listed it. So the aliases keep
// their relative order (agents.claudePath: REAL_CLAUDE before CLAUDE_PATH, as
// capabilities.js reads them today), under the canonical name. Wire rows have
// exactly one spelling and are never read.
export function rowSpellings(row) {
  if (row.wire) return [row.env];
  const out = [];
  const add = (name) => {
    if (name && !out.includes(name)) out.push(name);
  };
  for (const name of [row.env, ...(row.aliases || [])]) {
    const twin = prefixTwin(name);
    if (twin && name.startsWith(LEGACY_PREFIX)) add(twin);
    add(name);
    if (twin && name.startsWith(CANONICAL_PREFIX) && name !== row.env) add(twin);
  }
  add(prefixTwin(row.env));
  return out;
}

function diagnostic(level, code, row, env, source, extra = {}) {
  return { level, code, key: row ? row.key : null, env, source, ...extra };
}

// settings.json is nested; a row's key is its path there (config/settings.js
// reads a stored value through it too).
export function settingsValue(settings, key) {
  let node = settings;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
    node = node[part];
  }
  return node;
}

function clampNumber(row, n) {
  if (typeof row.min === "number" && n < row.min) return { value: row.min, clamped: true };
  if (typeof row.max === "number" && n > row.max) return { value: row.max, clamped: true };
  return { value: n, clamped: false };
}

// A numeric value through zeroMeans and min..max. `n` is already a number of
// the row's grammar.
function resolveNumber(row, n) {
  if (n === 0) {
    if (row.zeroMeans === "default") return { value: row.default, clamped: false };
    if (row.zeroMeans === "unbounded") return { value: 0, clamped: false };
  }
  return clampNumber(row, n);
}

// One non-empty value through the row's type: {value, clamped} or {invalid: true}.
// `raw` is a trimmed string (env layers, or a string in settings.json) or a typed
// settings value.
export function coerceValue(row, raw) {
  if (typeof row.parse === "function") {
    // A parse row owns its range, but zeroMeans "default" still comes first.
    if (row.zeroMeans === "default" && (raw === 0 || (typeof raw === "string" && /^-?0+$/.test(raw)))) {
      return { value: row.default, clamped: false };
    }
    const value = row.parse(raw);
    return value === undefined ? { invalid: true } : { value, clamped: false };
  }
  const text = typeof raw === "string" ? raw : null;
  switch (row.type) {
    case "bool": {
      if (typeof raw === "boolean") return { value: raw, clamped: false };
      const word = text?.toLowerCase();
      if (BOOL_TRUE.has(word)) return { value: true, clamped: false };
      if (BOOL_FALSE.has(word)) return { value: false, clamped: false };
      return { invalid: true };
    }
    case "int":
    case "ms":
    case "bytes":
    case "pct": {
      const grammar = row.type === "pct" ? DECIMAL_NUMBER : WHOLE_NUMBER;
      let n;
      if (typeof raw === "number") n = raw;
      else if (text !== null && grammar.test(text)) n = Number(text);
      else return { invalid: true };
      if (!Number.isFinite(n) || (row.type !== "pct" && !Number.isInteger(n))) return { invalid: true };
      return resolveNumber(row, n);
    }
    case "enum":
      return text !== null && row.values.includes(text) ? { value: text, clamped: false } : { invalid: true };
    case "list": {
      if (Array.isArray(raw)) {
        if (!raw.every((item) => typeof item === "string")) return { invalid: true };
        return { value: Object.freeze(raw.map((item) => item.trim()).filter(Boolean)), clamped: false };
      }
      if (text === null) return { invalid: true };
      const items = text.split(row.separator || ":").map((item) => item.trim()).filter(Boolean);
      return { value: Object.freeze(items), clamped: false };
    }
    case "url": {
      if (text === null) return { invalid: true };
      try {
        new URL(text);
      } catch {
        return { invalid: true };
      }
      return { value: text, clamped: false };
    }
    case "string":
    case "path":
    case "secret":
      return text !== null ? { value: text, clamped: false } : { invalid: true };
    default:
      return { invalid: true };
  }
}

// What a settings write (config/settings.js's patch, `settings.mjs set`)
// stores for one non-empty value: {value} or {invalid: true, want}. It is the
// row's coerced value, but a number is stored as given: 0 under zeroMeans
// stays 0, so it keeps meaning the default as an env 0 does (stored as the
// default's number it would pin today's default), and a value outside
// min..max is refused, naming the range (stored clamped, it would hide the
// clamp a boot warns about for an env or a hand-written value).
export function settingInput(row, raw) {
  const coerced = coerceValue(row, raw);
  if (coerced.invalid || coerced.clamped) return { invalid: true, want: settingWant(row) };
  const plainNumber = NUMERIC_TYPES.includes(row.type) && typeof row.parse !== "function";
  if (plainNumber && row.zeroMeans && Number(raw) === 0) return { value: 0 };
  return { value: coerced.value };
}

// What a row takes, for a refusal's "<key> takes <want>".
export function settingWant(row) {
  if (row.type === "enum") return `one of ${row.values.join(", ")}`;
  if (!NUMERIC_TYPES.includes(row.type) || typeof row.parse === "function") return `a ${row.type}`;
  const unit = { int: "a whole number", ms: "a whole number of milliseconds", bytes: "a whole number of bytes", pct: "a number" }[row.type];
  const hasMin = typeof row.min === "number";
  const hasMax = typeof row.max === "number";
  const range = hasMin && hasMax ? ` from ${row.min} to ${row.max}` : hasMin ? ` from ${row.min} up` : hasMax ? ` up to ${row.max}` : "";
  const zero = row.zeroMeans === "default" ? `, or 0 for the default ${row.default}` : row.zeroMeans === "unbounded" ? ", or 0 for no limit" : "";
  return `${unit}${range}${zero}`;
}

// The set spellings of `row` in one env layer, in precedence order.
function setSpellings(row, layerEnv) {
  return rowSpellings(row).filter((name) => typeof layerEnv[name] === "string");
}

// Did the process layer set `name` in either prefix (an empty value included)?
// The env-file load never fills over such a key, so its file line is shadowed.
function setInProcess(name, processEnv) {
  return typeof processEnv[name] === "string" || (isPrefixedName(name) && typeof processEnv[prefixTwin(name)] === "string");
}

// The value a set-but-empty spelling gives an `emptyMeans: "value"` row.
function emptyValue(row) {
  if (NUMERIC_TYPES.includes(row.type)) return resolveNumber(row, 0).value;
  return row.type === "list" ? Object.freeze([]) : "";
}

// Resolves one row to {value, source}. Pushes diagnostics, and an isolation
// row's differing spellings onto isolationConflicts (resolveConfig throws).
function resolveRow(row, { processEnv, fileEnv, settings, mode }, diagnostics, isolationConflicts) {
  const sources = row.sources || [];
  const fileAllowed = sources.includes("file") && (!Array.isArray(row.fileModes) || row.fileModes.includes(mode));
  const fileNames = setSpellings(row, fileEnv);
  // A credential or integration line refused by fileModes is expected (the
  // shared .env.local is the primary's, 2.6a and 2.11): info, aggregated into
  // one log line each, never the card.
  if (fileNames.length && !fileAllowed) {
    const expected = (row.secret || String(row.key).startsWith("integrations.")) && sources.includes("file");
    const level = expected ? "info" : "warn";
    diagnostics.push(diagnostic(level, "file-forbidden", row, fileNames[0], "file"));
  }
  const layers = [
    ["process", processEnv, sources.includes("process")],
    ["file", fileEnv, fileAllowed],
  ];
  for (const [layer, layerEnv, allowed] of layers) {
    if (!allowed) continue;
    let names = setSpellings(row, layerEnv);
    // Only an `emptyMeans: "unset"` row reaches the file layer after the process
    // layer set one of its spellings (to ""): that spelling's file line stays shadowed.
    if (layer === "file") names = names.filter((name) => !setInProcess(name, processEnv));
    if (row.emptyMeans === "unset") names = names.filter((name) => layerEnv[name].trim() !== "");
    if (!names.length) continue;
    const trimmed = names.map((name) => layerEnv[name].trim());
    if (trimmed.some((value) => value !== trimmed[0])) {
      const differing = names.filter((name, i) => trimmed[i] !== trimmed[0]);
      if (row.isolation) isolationConflicts.push({ layer, names: [names[0], ...differing] });
      else {
        // Named by the spelling that loses, so the card points at the line not in effect.
        for (const name of differing) {
          diagnostics.push(diagnostic("warn", "conflict", row, name, layer, { reason: `overridden by ${names[0]}` }));
        }
      }
    }
    for (const name of names) {
      if (name !== row.env) diagnostics.push(diagnostic("info", "deprecated-alias", row, name, layer));
    }
    const value = trimmed[0];
    if (value === "") {
      if (row.secret) return { value: undefined, source: "none" };
      const spelling = { name: names[0], empty: true };
      if (row.emptyMeans === "value") return { value: emptyValue(row), source: layer, spelling };
      return { value: row.default, source: layer, spelling };
    }
    const spelling = { name: names[0], empty: false };
    const coerced = coerceValue(row, value);
    if (coerced.invalid) {
      diagnostics.push(diagnostic("warn", "invalid", row, names[0], layer));
      return { value: row.default, source: layer, spelling };
    }
    if (coerced.clamped) diagnostics.push(diagnostic("warn", "clamped", row, names[0], layer));
    return { value: coerced.value, source: layer, spelling };
  }
  if (sources.includes("settings")) {
    const raw = settingsValue(settings, row.key);
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value !== undefined && value !== null && value !== "") {
      const coerced = coerceValue(row, value);
      if (coerced.invalid) {
        diagnostics.push(diagnostic("warn", "invalid", row, null, "settings"));
        return { value: row.default, source: "settings" };
      }
      if (coerced.clamped) diagnostics.push(diagnostic("warn", "clamped", row, null, "settings"));
      return { value: coerced.value, source: "settings" };
    }
  }
  return { value: row.default, source: "default" };
}

// Names in an env layer that no row claims: unknown (a SCRIPTORIUM_/REPORT_VIEWER_
// name that matches no row) or removed (a removed row's spelling). Wire names are
// expected in a server started from an app terminal and are ignored, and so is a
// wire name's blank SCRIPTORIUM_ twin (the probe harness blanks
// SCRIPTORIUM_CURSOR_PLUGIN that way). A set twin stays unknown: it is likely a
// misnamed input (SCRIPTORIUM_BIN_DIR for BIN_DIR_OVERRIDE). The one exception is
// a wire row spelled SCRIPTORIUM_ (2.13's API_TOKEN_HEADER): its REPORT_VIEWER_
// twin, set, is that wire value too (phase 1's fold made it; 2.12 removed the fold).
function strayNames(layer, layerEnv, index, diagnostics) {
  for (const name of Object.keys(layerEnv)) {
    if (typeof layerEnv[name] !== "string") continue;
    const owner = index.get(name);
    const twin = index.get(prefixTwin(name));
    const foldedWire = twin?.wire && (layerEnv[name].trim() === ""
      || (name.startsWith(LEGACY_PREFIX) && twin.env === prefixTwin(name)));
    if (owner?.removed) {
      diagnostics.push(diagnostic("warn", "removed", owner, name, layer, { reason: owner.removed }));
    } else if (!owner && isPrefixedName(name) && !foldedWire) {
      diagnostics.push(diagnostic("warn", "unknown", null, name, layer));
    }
  }
}

// name -> row, over every row's spellings (removed rows included).
export function spellingIndex(schema) {
  const index = new Map();
  for (const row of schema) {
    for (const name of rowSpellings(row)) if (!index.has(name)) index.set(name, row);
    if (row.exportAs && !index.has(row.exportAs)) index.set(row.exportAs, row);
  }
  return index;
}

// A row as the preset sees it: under `legacy`, a row with a legacyDefault
// defaults to it; otherwise the row itself.
export function presetRow(row, preset) {
  return preset === "legacy" && row && row.legacyDefault !== undefined ? { ...row, default: row.legacyDefault } : row;
}

export function resolveConfig({ processEnv = {}, fileEnv = {}, settings = {}, schema, mode, preset = "default" } = {}) {
  if (!Array.isArray(schema)) throw new TypeError("resolveConfig: schema must be an array of rows");
  const diagnostics = [];
  const isolationConflicts = [];
  const values = {};
  const sources = {};
  const spellings = {};
  const ctx = { processEnv: processEnv || {}, fileEnv: fileEnv || {}, settings: settings || {}, mode };
  for (const row of schema) {
    if (row.wire || row.removed) continue;
    const resolved = resolveRow(presetRow(row, preset), ctx, diagnostics, isolationConflicts);
    values[row.key] = resolved.value;
    sources[row.key] = resolved.source;
    if (resolved.spelling) spellings[row.key] = Object.freeze(resolved.spelling);
  }
  if (isolationConflicts.length) {
    const label = ({ layer, names }) => `${names.join(" vs ")} (${layer === "file" ? "an env file" : "the environment"})`;
    throw new Error(
      `[config] conflicting spellings for isolation keys (unset one, or make them equal): ${isolationConflicts.map(label).join(", ")}`,
    );
  }
  const index = spellingIndex(schema);
  strayNames("process", ctx.processEnv, index, diagnostics);
  strayNames("file", ctx.fileEnv, index, diagnostics);
  return {
    values: Object.freeze(values), sources: Object.freeze(sources), spellings: Object.freeze(spellings),
    diagnostics: Object.freeze(diagnostics),
  };
}

// --- Schema well-formedness ---------------------------------------------------
// Every problem with a schema, as strings naming the row (probe-config-schema
// requires none). Field names outside ROW_FIELDS are problems too, so a typo
// such as `defualt` cannot silently drop a default.
export const ROW_FIELDS = Object.freeze([
  "key", "env", "aliases", "type", "values", "min", "max", "default", "zeroMeans", "parse", "scope",
  "external", "secret", "wire", "exportAs", "sources", "fileModes", "passTo", "restartRequired", "doc",
  "deprecated", "removed", "isolation", "separator", "emptyMeans", "settingsCreate", "legacyDefault",
]);
// The child-env purposes a row may be passed to (2.4a).
export const PASS_TO_PURPOSES = Object.freeze(["terminal", "agent-run", "git", "tool", "server-boot", "self"]);
const KEY_RE = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;

function rowProblems(row) {
  const out = [];
  const label = row && typeof row.key === "string" ? row.key : JSON.stringify(row?.env ?? row);
  const bad = (what) => out.push(`${label}: ${what}`);
  if (!row || typeof row !== "object") return [`${label}: not an object`];
  for (const field of Object.keys(row)) if (!ROW_FIELDS.includes(field)) bad(`unknown field ${field}`);
  if (typeof row.key !== "string" || !KEY_RE.test(row.key)) bad("key must be dotted camelCase");
  if (typeof row.env !== "string" || !ENV_NAME_RE.test(row.env)) bad("env must be an UPPER_SNAKE name");
  const aliases = row.aliases ?? [];
  if (!Array.isArray(aliases) || !aliases.every((a) => typeof a === "string" && ENV_NAME_RE.test(a))) {
    bad("aliases must be UPPER_SNAKE names");
  }
  if (out.length) return out; // the checks below read env and aliases
  if (row.removed !== undefined) {
    if (typeof row.removed !== "string" || !row.removed.trim()) bad("removed needs a one-line reason");
    for (const field of ["type", "default", "wire", "exportAs", "secret", "external", "legacyDefault"]) {
      if (row[field] !== undefined) bad(`a removed row has no ${field}`);
    }
    return out;
  }
  if (row.legacyDefault !== undefined) {
    // A legacyDefault obeys what a default does (the row checked with it as
    // its default), on an input row that is no credential.
    if (row.wire || row.secret) bad("legacyDefault is for an input row that is no credential");
    else {
      const { legacyDefault, ...asDefault } = row;
      for (const problem of rowProblems({ ...asDefault, default: legacyDefault })) {
        // Only the default's own checks ("default ...", "a <type> default ...").
        if (/: (?:a \w+ )?default\b/.test(problem)) out.push(problem.replace(/(: (?:a \w+ )?)default\b/, "$1legacyDefault"));
      }
    }
  }
  if (!ROW_TYPES.includes(row.type)) bad(`type must be one of ${ROW_TYPES.join("|")}`);
  if (!ROW_SCOPES.includes(row.scope)) bad(`scope must be one of ${ROW_SCOPES.join("|")}`);
  if (typeof row.doc !== "string" || !row.doc.trim()) bad("doc must be a non-empty line");
  if (typeof row.doc === "string" && /\n/.test(row.doc)) bad("doc must be one line");
  for (const flag of ["external", "secret", "wire", "isolation", "restartRequired"]) {
    if (row[flag] !== undefined && typeof row[flag] !== "boolean") bad(`${flag} must be a boolean`);
  }
  if (row.wire) {
    if (aliases.length) bad("a wire row has exactly one spelling (no aliases)");
    if (row.sources !== undefined && row.sources.length) bad("a wire row is never read (no sources)");
    if (row.exportAs !== undefined) bad("a wire row has no exportAs (it is the wire name)");
    if (!isPrefixedName(row.env)) bad("a wire name is REPORT_VIEWER_-prefixed");
    return out;
  }
  const sources = row.sources;
  if (!Array.isArray(sources) || !sources.every((s) => ROW_SOURCES.includes(s)) || !sources.includes("process")) {
    bad(`sources must be a subset of ${ROW_SOURCES.join("|")} that includes process`);
  } else if (new Set(sources).size !== sources.length) bad("sources has a duplicate");
  if (row.settingsCreate !== undefined) {
    if (row.settingsCreate !== false) bad("settingsCreate is false or absent");
    else if (!Array.isArray(sources) || !sources.includes("settings")) bad("settingsCreate is for a settings row");
  }
  if (row.fileModes !== undefined &&
    (!Array.isArray(row.fileModes) || !row.fileModes.length || !row.fileModes.every((m) => INSTANCE_MODES.includes(m)))) {
    bad(`fileModes must be a non-empty subset of ${INSTANCE_MODES.join("|")}`);
  }
  if (row.passTo !== undefined && (!Array.isArray(row.passTo) || !row.passTo.every((p) => PASS_TO_PURPOSES.includes(p)))) {
    bad(`passTo must be a subset of ${PASS_TO_PURPOSES.join("|")}`);
  }
  if (row.external && isPrefixedName(row.env)) bad("an external name is never SCRIPTORIUM_/REPORT_VIEWER_-prefixed");
  if (row.env.startsWith(LEGACY_PREFIX)) bad("env is the canonical SCRIPTORIUM_ spelling; REPORT_VIEWER_ goes in aliases");
  if (row.env.startsWith(CANONICAL_PREFIX) && isPrefixedName(row.env) && !aliases.includes(prefixTwin(row.env))) {
    bad(`aliases must list ${prefixTwin(row.env)} (the legacy spelling)`);
  }
  if (row.type === "secret" && row.secret !== true) bad("a secret-typed row is secret: true");
  if (row.emptyMeans !== undefined) {
    if (!EMPTY_MEANS.includes(row.emptyMeans)) bad(`emptyMeans must be one of ${EMPTY_MEANS.join("|")}`);
    else if (row.secret) bad("a secret row's empty value is always suppressed (no emptyMeans)");
    else if (row.emptyMeans === "value" && !EMPTY_VALUE_TYPES.includes(row.type)) {
      bad(`emptyMeans "value" is for ${EMPTY_VALUE_TYPES.join("|")} rows`);
    }
  }
  if (row.parse !== undefined && (row.min !== undefined || row.max !== undefined)) {
    bad("a parse row owns its range (no min/max)");
  }
  if (row.exportAs !== undefined && (typeof row.exportAs !== "string" || !isPrefixedName(row.exportAs))) {
    bad("exportAs is a REPORT_VIEWER_-prefixed wire name");
  }
  if (row.parse !== undefined && typeof row.parse !== "function") bad("parse must be a function");
  if (row.deprecated !== undefined && (typeof row.deprecated !== "string" || !row.deprecated.trim())) bad("deprecated needs a reason");
  const numeric = NUMERIC_TYPES.includes(row.type);
  if (numeric) {
    if (!ZERO_MEANS.includes(row.zeroMeans)) bad(`a numeric row needs zeroMeans (${ZERO_MEANS.join("|")})`);
    for (const bound of ["min", "max"]) {
      if (row[bound] !== undefined && !Number.isFinite(row[bound])) bad(`${bound} must be a number`);
    }
    if (Number.isFinite(row.min) && Number.isFinite(row.max) && row.min > row.max) bad("min > max");
    if (row.default !== undefined && row.default !== null) {
      if (!Number.isFinite(row.default)) bad("default must be a number");
      else if ((Number.isFinite(row.min) && row.default < row.min) || (Number.isFinite(row.max) && row.default > row.max)) {
        bad("default is outside min..max");
      }
    }
  } else {
    for (const field of ["zeroMeans", "min", "max"]) if (row[field] !== undefined) bad(`${field} is for numeric rows only`);
  }
  if (row.type === "enum") {
    if (!Array.isArray(row.values) || !row.values.length || !row.values.every((v) => typeof v === "string")) {
      bad("an enum row needs values");
    } else if (row.default !== undefined && row.default !== null && !row.values.includes(row.default)) {
      bad("default is not one of values");
    }
  } else if (row.values !== undefined) bad("values is for enum rows only");
  if (row.type === "bool" && row.default !== undefined && row.default !== null && typeof row.default !== "boolean") {
    bad("a bool default is true, false or absent");
  }
  if (row.type === "list") {
    if (row.separator !== undefined && (typeof row.separator !== "string" || !row.separator)) bad("separator must be a string");
    if (row.default !== undefined && row.default !== null && !Array.isArray(row.default)) bad("a list default is an array");
  } else if (row.separator !== undefined) bad("separator is for list rows only");
  if (["string", "path", "url", "secret"].includes(row.type) && row.default !== undefined && row.default !== null &&
    typeof row.default !== "string") {
    bad("a string default is a string");
  }
  return out;
}

export function schemaProblems(schema) {
  if (!Array.isArray(schema)) return ["the schema is not an array"];
  const out = [];
  const keys = new Map();
  const inputNames = new Map();
  const wireNames = new Map();
  for (const row of schema) {
    out.push(...rowProblems(row));
    if (!row || typeof row.key !== "string") continue;
    if (keys.has(row.key)) out.push(`${row.key}: duplicate key`);
    keys.set(row.key, row);
    const aliases = row.aliases ?? [];
    if (typeof row.env !== "string" || !Array.isArray(aliases) || !aliases.every((a) => typeof a === "string")) continue;
    if (row.wire) {
      if (wireNames.has(row.env)) out.push(`${row.key}: wire name ${row.env} also exported by ${wireNames.get(row.env).key}`);
      wireNames.set(row.env, row);
      continue;
    }
    for (const name of rowSpellings(row)) {
      const owner = inputNames.get(name);
      if (owner && owner !== row) out.push(`${row.key}: spelling ${name} already belongs to ${owner.key}`);
      inputNames.set(name, row);
    }
    if (row.exportAs) {
      if (wireNames.has(row.exportAs)) out.push(`${row.key}: wire name ${row.exportAs} also exported by ${wireNames.get(row.exportAs).key}`);
      wireNames.set(row.exportAs, row);
    }
  }
  // A wire name may equal an input spelling only through that row's exportAs.
  for (const [name, wireRow] of wireNames) {
    const owner = inputNames.get(name);
    if (owner && owner !== wireRow) out.push(`${wireRow.key}: wire name ${name} is also an input spelling of ${owner.key}`);
  }
  return out;
}

// The wire set a schema declares: wire rows plus every input row's exportAs.
export function schemaWireNames(schema) {
  const out = new Set();
  for (const row of schema) {
    if (row.wire) out.add(row.env);
    else if (row.exportAs) out.add(row.exportAs);
  }
  return out;
}

// The boot log lines for a diagnostics list: one `[config] <level> <code>
// <key|env> source=<s>` line each, except deprecated-alias and a refused
// credential or integration line, each kind aggregated into one info line
// (none raises a card).
// Names only, never a value.
export function diagnosticLines(diagnostics) {
  const lines = [];
  const aliases = new Set();
  const credentials = new Set();
  const integrations = new Set();
  for (const d of diagnostics) {
    if (d.code === "deprecated-alias") {
      aliases.add(d.env);
      continue;
    }
    if (d.code === "file-forbidden" && d.level === "info") {
      (String(d.key).startsWith("integrations.") ? integrations : credentials).add(d.env);
      continue;
    }
    const reason = d.reason ? ` (${d.reason})` : "";
    lines.push(`[config] ${d.level} ${d.code} ${d.key ?? d.env} source=${d.source}${reason}`);
  }
  if (aliases.size) {
    lines.push(
      `[config] info deprecated-alias ${aliases.size} deprecated REPORT_VIEWER_* names in use; ` +
        "`npm run config:gen -- --rename-hints --plist <service plist>` lists the new spellings",
    );
  }
  if (credentials.size) {
    lines.push(
      `[config] info file-forbidden ${credentials.size} credential lines in the env files are not used: ` +
        "only the primary instance reads them",
    );
  }
  if (integrations.size) {
    lines.push(
      `[config] info file-forbidden ${integrations.size} integration lines in the env files are not used: ` +
        "only the primary instance reads them",
    );
  }
  return lines;
}

// --- Env files and the resolved env view ------------------------------------------
// A line's value (phase 0 increment 0.13; moved here from config.js so the
// precheck parses exactly as the boot does): one surrounding quote pair is
// stripped and the inside kept verbatim, `#` included (env-file.js writes such
// values and never escapes); a quoted value may be followed by ` # comment`. In
// an unquoted value a `#` at the start or after whitespace starts a comment,
// cut with the whitespace before it: `KEY=   # note` is "", `KEY=a #b` is "a",
// `KEY=a#b` is "a#b". The whole-pair check runs first so env-file.js's writes
// read back, so a comment after a quoted value must not end in that same quote
// (`KEY="a" # "b"` reads as `a" # "b`). scripts/slack-relay.sh file_value
// mirrors this rule.
export function envFileValue(rawValue) {
  const value = rawValue.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    if (value.length >= 2 && value.endsWith(quote)) return value.slice(1, -1);
    const close = value.indexOf(quote, 1);
    if (close > 0 && /^\s+#/.test(value.slice(close + 1))) return value.slice(1, close);
  }
  return value.replace(/(^|\s)#.*$/, "").trim();
}

// An env file's `KEY=value` lines as [key, value] pairs in file order, every
// line kept (callers pick which of a repeated key wins). Blank lines, `#`
// lines and lines that are not an assignment are skipped.
export function parseEnvText(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) out.push([match[1], envFileValue(match[2])]);
  }
  return out;
}

// The name a value is stored under in the app's env view: the REPORT_VIEWER_
// spelling of a prefixed name (what every reader still uses until 2.4b), the
// name itself otherwise. internalName(row) is the row's own.
function internalSpelling(name) {
  return name.startsWith(CANONICAL_PREFIX) ? prefixTwin(name) : name;
}
export function internalName(row) {
  return internalSpelling(row.env);
}

// A resolved value as the env string today's readers parse: a bool as "1"/"0",
// a number in decimal, a list joined with its separator (a set list with no
// items is the bare separator, which those readers split to none, never "",
// which they read as unset), anything else as is.
export function envString(row, value) {
  if (row.type === "bool") return value ? "1" : "0";
  if (Array.isArray(value)) return value.length ? value.join(row.separator || ":") : row.separator || ":";
  return String(value);
}

// The resolved config as an env object for the code that still parses strings
// (config.js's pure (env, liveInstance) functions), as the folded process.env
// read before 2.3b (2.12 removed that fold): every input row a layer set, under the internal name of the
// spelling that won (an agent binary's REAL_ alias stays itself, so
// capabilities.js names the override that was set; a settings value takes the
// row's own). A set-but-empty row is "", as it was; a row left at its default
// is absent, so each reader keeps its own fallback for "unset"; a value the
// loader refused carries the default.
export function envView(schema, resolution) {
  const out = {};
  for (const row of schema) {
    if (row.wire || row.removed) continue;
    const text = envViewText(row, resolution);
    if (text === undefined) continue;
    const spelling = resolution.spellings?.[row.key];
    out[spelling ? internalSpelling(spelling.name) : internalName(row)] = text;
  }
  return Object.freeze(out);
}

// One row's text in that view, or undefined where the view has no entry (the
// row at its default, unset or valueless). config/env.js readRowText serves it.
export function envViewText(row, { values, sources, spellings = {} }) {
  const value = values[row.key];
  if (spellings[row.key]?.empty) return "";
  if (value === undefined || value === null || sources[row.key] === "default" || sources[row.key] === "none") return undefined;
  return envString(row, value);
}

// The one card for the file-sourced problems (2.3b; the process-sourced ones,
// the plist's, are only logged): codes and names, never a value. null when
// there is none.
export function fileDiagnosticsCard(diagnostics) {
  const problems = diagnostics.filter((d) => d.source === "file" && d.level === "warn");
  if (!problems.length) return null;
  const item = (d) => `${d.code} ${d.env ?? d.key}${d.reason ? ` (${d.reason})` : ""}`;
  return {
    title: problems.length === 1 ? "An env file line is not used as written" : `${problems.length} env file lines are not used as written`,
    body: `${problems.map(item).join("; ")}. Fix or delete those lines in the env file; the server log has a [config] line for each.`,
  };
}
