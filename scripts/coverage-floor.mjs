#!/usr/bin/env node
// The coverage floor (phase 5 increment 5.6): each area's line coverage from
// c8's json-summary against test/coverage-floor.json.
//
//   node scripts/coverage-floor.mjs <coverage-summary.json> [--root DIR] [--floor FILE] [--tiers-exit N]
//
// Areas: src/server, plugins, shared and root (the root *.js modules, until
// phase 4's moves empty the root). The floor file maps an area to a lines
// percentage; null (or a missing area) is unset: reported, never failed. The
// floor is set from a nightly's numbers minus 2 and only ever raised by hand.
// Prints one line per area and exits 1 when an area falls below its floor, 2 on
// a usage error or an unreadable file. `--tiers-exit` (coverage.sh's probe run)
// only adds a line: coverage counts what ran.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const AREAS = Object.freeze(["src/server", "plugins", "shared", "root"]);

// The area a checkout-relative path belongs to, or null.
export function areaOf(rel) {
  const parts = rel.split(/[\\/]/);
  if (parts.length === 1) return rel.endsWith(".js") ? "root" : null;
  if (parts[0] === "src" && parts[1] === "server") return "src/server";
  if (parts[0] === "plugins" || parts[0] === "shared") return parts[0];
  return null;
}

// { area: {covered, total, pct} } from c8's json-summary (absolute paths, plus "total").
export function areaLines(summary, root) {
  const out = Object.fromEntries(AREAS.map((area) => [area, { covered: 0, total: 0, pct: null }]));
  for (const [file, metrics] of Object.entries(summary)) {
    if (file === "total") continue;
    const area = areaOf(path.relative(root, file));
    if (!area || !metrics?.lines) continue;
    out[area].covered += metrics.lines.covered;
    out[area].total += metrics.lines.total;
  }
  for (const value of Object.values(out)) value.pct = value.total ? (100 * value.covered) / value.total : null;
  return out;
}

// [{area, pct, floor, ok}] for each area.
export function judge(lines, floors) {
  return AREAS.map((area) => {
    const floor = typeof floors?.[area] === "number" ? floors[area] : null;
    const { pct } = lines[area];
    return { area, pct, floor, ok: floor === null || (pct !== null && pct >= floor) };
  });
}

function main(argv) {
  const args = [...argv];
  const take = (flag) => {
    const at = args.indexOf(flag);
    if (at === -1) return null;
    const value = args[at + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    args.splice(at, 2);
    return value;
  };
  let root, floorFile, tiersExit;
  try {
    root = path.resolve(take("--root") ?? ROOT);
    floorFile = path.resolve(take("--floor") ?? path.join(ROOT, "test", "coverage-floor.json"));
    tiersExit = take("--tiers-exit");
  } catch (error) {
    console.error(`coverage-floor: ${error.message}`);
    return 2;
  }
  if (args.length !== 1) {
    console.error("usage: node scripts/coverage-floor.mjs <coverage-summary.json> [--root DIR] [--floor FILE] [--tiers-exit N]");
    return 2;
  }
  let summary, floors;
  try {
    summary = JSON.parse(fs.readFileSync(args[0], "utf8"));
    floors = JSON.parse(fs.readFileSync(floorFile, "utf8"));
  } catch (error) {
    console.error(`coverage-floor: ${error.message}`);
    return 2;
  }
  const lines = areaLines(summary, root);
  const rows = judge(lines, floors);
  console.log(`\nLines by area (floor: ${path.relative(ROOT, floorFile) || floorFile})`);
  for (const { area, pct, floor, ok } of rows) {
    const { covered, total } = lines[area];
    const shown = pct === null ? "no files" : `${pct.toFixed(2)}% (${covered}/${total})`;
    const verdict = floor === null ? "floor unset" : `floor ${floor}%${ok ? "" : ": BELOW"}`;
    console.log(`  ${area.padEnd(11)} ${shown.padEnd(24)} ${verdict}`);
  }
  if (tiersExit !== null && tiersExit !== "0") console.log(`  (the probe run exited ${tiersExit}: these count what ran)`);
  const below = rows.filter((row) => !row.ok).map((row) => row.area);
  if (below.length) {
    console.log(`coverage-floor: below the floor: ${below.join(", ")}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
