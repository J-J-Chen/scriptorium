#!/usr/bin/env node
// Sums a server log's API token lines (api-token.js, phase 2 increment 2.13)
// over a window: the evidence 2.14's enforce flip is gated on.
//
//   node scripts/api-auth-report.mjs --log <path> --since <epoch ms> [--json]
//
// Reads `[api-auth] miss|refused|first-contact class=<c> path=<prefix> n=<n>
// wall=<ms>` lines whose wall is at or after --since and sums n per kind, class
// and path prefix. It also counts the `[boot]` lines in the window (any line
// carrying wall=) and the boots among them (`[boot] modules loaded`), so a
// window can be shown to span a restart. The server rotates its log
// (src/server/core/log-rotate.js, 4.11: copied to <log>.1, then emptied), so
// <log>.1, when there is one, is read first: a window that spans a rotation
// starts there (lines before --since are skipped either way). Read-only; the
// log holds no token, and neither does this output. Exit 0, or 2 on a usage
// error or an unreadable log.
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const AUTH_LINE = /^\[api-auth\] (miss|refused|first-contact) class=(\S+) path=(\S+) n=(\d+) wall=(\d+)\s*$/;
const BOOT_LINE = /^\[boot\] (.*?) t\+\d+ms wall=(\d+)\b/;
const KINDS = ["miss", "refused", "first-contact"];
const MISS_CLASSES = ["browser", "shim", "cli", "unknown"];
// Enforce (2.14) also refuses a browser's first contact and a bad launch nonce.
const REFUSED_CLASSES = [...MISS_CLASSES, "first-contact", "launch"];

// The window's sums: { rows: [{kind, class, path, n}], totals: {kind: {class: n}},
// bootLines, boots }. Pure: takes the log text.
export function summarizeAuthLog(text, { since = 0 } = {}) {
  const sums = new Map();
  const totals = Object.fromEntries(KINDS.map((kind) => [kind, {}]));
  let bootLines = 0;
  let boots = 0;
  for (const line of String(text).split("\n")) {
    const auth = AUTH_LINE.exec(line);
    if (auth) {
      const [, kind, cls, prefix, n, wall] = auth;
      if (Number(wall) < since) continue;
      const key = `${kind} ${cls} ${prefix}`;
      sums.set(key, { kind, class: cls, path: prefix, n: (sums.get(key)?.n ?? 0) + Number(n) });
      totals[kind][cls] = (totals[kind][cls] ?? 0) + Number(n);
      continue;
    }
    const boot = BOOT_LINE.exec(line);
    if (boot && Number(boot[2]) >= since) {
      bootLines += 1;
      if (boot[1] === "modules loaded") boots += 1;
    }
  }
  const rows = [...sums.values()].sort((a, b) =>
    KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.class.localeCompare(b.class) || a.path.localeCompare(b.path));
  return { rows, totals, bootLines, boots };
}

// The log's text, its rotated generation (<log>.1) first when there is one:
// {text, rotated}. Throws as readFileSync does for the live log; a missing .1
// is no rotation.
export function readRotatedLog(file) {
  let older = "";
  try {
    older = fs.readFileSync(`${file}.1`, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const live = fs.readFileSync(file, "utf8");
  if (!older) return { text: live, rotated: false };
  return { text: older.endsWith("\n") ? older + live : `${older}\n${live}`, rotated: true };
}

export function formatReport(summary, { since, log, rotated = false }) {
  const out = [`api-auth since ${new Date(since).toISOString()} (${since}) in ${log}${rotated ? ` (and ${log}.1)` : ""}`];
  out.push(`boots: ${summary.boots} ([boot] lines: ${summary.bootLines})`);
  if (!summary.rows.length) out.push("no [api-auth] lines in the window");
  for (const row of summary.rows) out.push(`${row.kind.padEnd(13)} ${row.class.padEnd(13)} ${row.path.padEnd(36)} ${row.n}`);
  const sumLine = (kind, classes) => classes.map((cls) => `${cls}=${summary.totals[kind][cls] ?? 0}`).join(" ");
  out.push(`totals: miss ${sumLine("miss", MISS_CLASSES)}; refused ${sumLine("refused", REFUSED_CLASSES)}; first-contact=${
    Object.values(summary.totals["first-contact"]).reduce((a, b) => a + b, 0)}`);
  return out.join("\n");
}

function usage(message) {
  if (message) process.stderr.write(`api-auth-report: ${message}\n`);
  process.stderr.write("usage: api-auth-report.mjs --log <path> --since <epoch ms> [--json]\n");
  process.exit(2);
}

function main(argv) {
  const args = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--log" || arg === "--since") {
      if (i + 1 >= argv.length) usage(`${arg} needs a value`);
      args[arg.slice(2)] = argv[++i];
    } else usage(`unknown argument ${arg}`);
  }
  if (!args.log) usage("--log is required");
  if (args.since === undefined || !/^\d+$/.test(args.since)) usage("--since needs an epoch ms");
  const since = Number(args.since);
  let read;
  try {
    read = readRotatedLog(args.log);
  } catch (error) {
    usage(`cannot read ${args.log} (${error?.code || "error"})`);
  }
  const summary = summarizeAuthLog(read.text, { since });
  const { rotated } = read;
  process.stdout.write(args.json ? `${JSON.stringify({ since, log: args.log, rotated, ...summary })}\n` : `${formatReport(summary, { since, log: args.log, rotated })}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
