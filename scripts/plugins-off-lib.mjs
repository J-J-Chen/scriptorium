// Every plugin off, for a probe server (probe-plugins-off's recipe, shared with
// probe-http-envelope, 4.5a). Pass the manifests from scripts/plugins-index.mjs
// loadPlugins (manifest.js only), never plugins/index.js: that one also imports
// each plugin's server side, which reaches config.js, whose load would read the
// checkout's .env.local and scrub credential and instance names from this
// process's env.
//
// pluginsOff(manifests) -> {settings(), env}:
//   - settings(): probe-lib's default seed (an existing install: onboarding
//     done) with every manifest's and feature's enable key false;
//   - env: every spelling of every enable row and alias removed (a shell export
//     must not decide a leg), and a liveSetting manifest (slack: settings.json
//     never keeps it unregistered) turned off by its row's first env spelling
//     =0. A caller adds its own empty REPORT_VIEWER_ENV_FILES.
// keySpellings and enableEnvNames are exported for probe-plugins-off's on-legs.
//
// pluginsOn(manifests, {platform}) -> {settings(), env}: every plugin on at once
// (probe-route-table, 4.15):
//   - env: pluginsOff's env (no shell export decides), then every manifest's
//     probe.env whose platforms include `platform` (default process.platform;
//     one that leaves it out is unavailable whatever the env says), each name
//     replacing its other prefix's spelling. Two manifests that set one name
//     (either spelling) to different values throw: the union would decide for
//     one of them silently;
//   - settings(): probe-lib's default seed with every manifest's own enable key
//     true. Process env outranks settings.json (plugin-host.js), so the env
//     decides and the seed only agrees with it; feature keys keep the seed's
//     values (a feature's own default decides).
import { SCHEMA } from "../config/schema.js";
import { prefixTwin, rowSpellings } from "../config/load.js";
import { PROBE_DEFAULT_SETTINGS } from "./probe-lib.mjs";

// Every env spelling of a row key: the schema row's, else the manifest's own
// config row (its env and that env's other prefix).
export function keySpellings(manifest, key) {
  if (typeof key !== "string") return [];
  const row = SCHEMA.find((r) => r.key === key);
  if (row) return rowSpellings(row);
  const own = (Array.isArray(manifest.config) ? manifest.config : []).find((r) => r?.key === key);
  return own?.env ? [own.env, prefixTwin(own.env)].filter(Boolean) : [];
}

// The names that could turn a plugin or one of its features on.
export function enableEnvNames(manifest) {
  const units = [manifest, ...Object.values(manifest.features ?? {})];
  const names = new Set();
  for (const unit of units) {
    for (const name of keySpellings(manifest, unit?.settingsKey)) names.add(name);
    for (const alias of Array.isArray(unit?.enableAliases) ? unit.enableAliases : []) {
      if (typeof alias?.env !== "string") continue;
      names.add(alias.env);
      const twin = prefixTwin(alias.env);
      if (twin) names.add(twin);
    }
  }
  return [...names];
}

function setPath(doc, key, value) {
  const parts = key.split(".");
  let node = doc;
  for (const part of parts.slice(0, -1)) node = node[part] && typeof node[part] === "object" ? node[part] : (node[part] = {});
  node[parts.at(-1)] = value;
}

export function pluginsOff(manifests) {
  const cleared = Object.fromEntries(manifests.flatMap(enableEnvNames).map((name) => [name, undefined]));
  const liveOff = Object.fromEntries(manifests.filter((manifest) => manifest.liveSetting === true)
    .map((manifest) => [keySpellings(manifest, manifest.settingsKey)[0], "0"]).filter(([name]) => name));
  return {
    settings() {
      const doc = JSON.parse(JSON.stringify(PROBE_DEFAULT_SETTINGS));
      for (const manifest of manifests) {
        for (const unit of [manifest, ...Object.values(manifest.features ?? {})]) {
          if (typeof unit?.settingsKey === "string") setPath(doc, unit.settingsKey, false);
        }
      }
      return doc;
    },
    env: { ...cleared, ...liveOff },
  };
}

// The union of the manifests' probe.env recipes, keyed by one spelling each.
function probeEnvUnion(manifests, platform) {
  const union = new Map(); // name with its other prefix's spelling folded -> {name, value, id}
  for (const manifest of manifests) {
    if (Array.isArray(manifest.platforms) && !manifest.platforms.includes(platform)) continue;
    const recipe = manifest.probe?.env;
    if (!recipe || typeof recipe !== "object") continue;
    for (const [name, value] of Object.entries(recipe)) {
      const twin = prefixTwin(name);
      const folded = twin && twin < name ? twin : name;
      const seen = union.get(folded);
      if (seen && String(seen.value) !== String(value)) {
        throw new Error(`pluginsOn: ${manifest.id}'s probe.env sets ${name}=${value}, ${seen.id}'s ${seen.name}=${seen.value}`);
      }
      union.set(folded, { name, value: String(value), id: manifest.id });
    }
  }
  return [...union.values()];
}

export function pluginsOn(manifests, { platform = process.platform } = {}) {
  const env = { ...pluginsOff(manifests).env };
  for (const { name, value } of probeEnvUnion(manifests, platform)) {
    const twin = prefixTwin(name);
    if (twin) env[twin] = undefined;
    env[name] = value;
  }
  return {
    settings() {
      const doc = JSON.parse(JSON.stringify(PROBE_DEFAULT_SETTINGS));
      for (const manifest of manifests) {
        if (typeof manifest.settingsKey === "string") setPath(doc, manifest.settingsKey, true);
      }
      return doc;
    },
    env,
  };
}
