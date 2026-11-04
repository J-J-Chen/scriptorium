#!/usr/bin/env node
// Reads the hooks-first agent state shadow counts (agent-adapter-state.js,
// phase 4 increment 4.26): the evidence 4.27 reads when the S-HOOKS soak ends.
//
//   node scripts/agent-state-shadow-report.mjs <agent-state-shadow.json> [--json]
//
// Prints the covered span (since -> the newest last, in days), the totals, one
// row per key (disagreements first): adapter, legacyState, hooksState, agree,
// n, fromHooks (episodes whose hooksState a structured verdict decided at
// some point in the episode),
// transient (disagreements that ended inside the grace, never counted in n),
// first, last and the newest examples; then fromHooks/episodes per adapter.
// --json: {file, version, since, newest, spanDays, keys: [{key, adapter,
// legacyState, hooksState, agree, n, fromHooks, transient, first, last,
// examples}], totals: {keys, episodes, disagreeingKeys, disagreeingEpisodes,
// fromHooks, transientKeys, transientEpisodes}}. A key only `transient` holds
// has n 0 and null times.
//
// Read-only: readFileSync and JSON.parse, never loadStateFile, so it never
// moves a file aside. A newer version's file is read with a warning when it
// still validates. Exit 0, or 2 on a usage error or an unreadable or invalid
// file.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { SHADOW_ADAPTERS, parseShadowKey, summarizeShadow, validateShadowFile } from "../agent-adapter-state.js";
import { stateFileRow } from "../state-files.js";

const DAY_MS = 86_400_000;

// The report over a validated document (pure).
export function shadowReport(doc, { file = null } = {}) {
  const counts = doc.counts || {};
  const transient = doc.transient || {};
  const keys = [];
  for (const key of new Set([...Object.keys(counts), ...Object.keys(transient)])) {
    const parsed = parseShadowKey(key);
    if (!parsed) continue;
    const entry = Object.hasOwn(counts, key) ? counts[key] : null;
    keys.push({
      key, adapter: parsed.adapter, legacyState: parsed.legacyState, hooksState: parsed.hooksState, agree: parsed.agree,
      n: entry?.n ?? 0, fromHooks: entry?.fromHooks ?? 0, transient: Object.hasOwn(transient, key) ? transient[key] : 0,
      first: entry?.first ?? null, last: entry?.last ?? null, examples: entry ? [...entry.examples] : [],
    });
  }
  keys.sort((a, b) => Number(a.agree) - Number(b.agree) || b.n - a.n || b.transient - a.transient || a.key.localeCompare(b.key));
  const { since, newest, ...totals } = summarizeShadow(doc);
  const spanDays = since && newest ? Math.max(0, Math.round(((Date.parse(newest) - Date.parse(since)) / DAY_MS) * 10) / 10) : null;
  return { file, version: doc.version, since, newest, spanDays, keys, totals };
}

export function formatShadowReport(report) {
  const out = [`agent-state shadow${report.file ? `: ${report.file}` : ""}`];
  out.push(report.since
    ? `span: ${report.since} -> ${report.newest ?? "(no episode yet)"}${report.spanDays === null ? "" : ` (${report.spanDays} days)`}`
    : "span: empty (nothing recorded yet)");
  const t = report.totals;
  out.push(`keys=${t.keys} episodes=${t.episodes} disagreeing keys=${t.disagreeingKeys} episodes=${t.disagreeingEpisodes} ` +
    `fromHooks=${t.fromHooks} transient keys=${t.transientKeys} episodes=${t.transientEpisodes}`);
  if (report.keys.length) {
    const rows = [["adapter", "legacy", "hooks", "agree", "n", "fromHooks", "transient", "first", "last", "examples"]];
    for (const k of report.keys) {
      rows.push([k.adapter, k.legacyState, k.hooksState, k.agree ? "yes" : "NO", String(k.n), String(k.fromHooks),
        String(k.transient), k.first ?? "-", k.last ?? "-", k.examples.join(",") || "-"]);
    }
    const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
    for (const row of rows) out.push(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  "));
  }
  const adapters = [...new Set([...SHADOW_ADAPTERS, ...report.keys.map((k) => k.adapter)])];
  const share = adapters.map((adapter) => {
    const mine = report.keys.filter((k) => k.adapter === adapter);
    const n = mine.reduce((sum, k) => sum + k.n, 0);
    const hooks = mine.reduce((sum, k) => sum + k.fromHooks, 0);
    return `${adapter} ${hooks}/${n}${n ? ` (${Math.round((hooks / n) * 100)}%)` : ""}`;
  });
  out.push(`fromHooks/episodes: ${share.join(", ")}`);
  return out.join("\n");
}

function fail(message) {
  process.stderr.write(`agent-state-shadow-report: ${message}\n`);
  process.exit(2);
}

function usage(message) {
  if (message) process.stderr.write(`agent-state-shadow-report: ${message}\n`);
  process.stderr.write("usage: agent-state-shadow-report.mjs <agent-state-shadow.json> [--json]\n");
  process.exit(2);
}

function main(argv) {
  let json = false;
  let file = null;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) usage(`unknown argument ${arg}`);
    else if (file === null) file = arg;
    else usage("one file only");
  }
  if (!file) usage("the shadow file is required");
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    // A JSON.parse message quotes the bytes it choked on: never repeated.
    fail(`cannot read ${file} (${error instanceof SyntaxError ? "not valid JSON" : error?.code || "error"})`);
  }
  const supported = stateFileRow("agent-state-shadow").version;
  const version = doc?.version;
  if (!Number.isInteger(version) || version < 1) fail(`${file} has no version this report reads`);
  const verdict = validateShadowFile(doc);
  if (verdict !== true) fail(`${file} ${verdict}`);
  if (version > supported) {
    process.stderr.write(`agent-state-shadow-report: ${file} is v${version}, written by a newer version (this one reads v${supported}); ` +
      "reporting the fields it knows\n");
  }
  const report = shadowReport(doc, { file });
  process.stdout.write(json ? `${JSON.stringify(report)}\n` : `${formatShadowReport(report)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
