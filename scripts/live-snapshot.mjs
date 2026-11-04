#!/usr/bin/env node
// Read-only snapshot of a running instance's stable configuration, and a diff
// of two snapshots (phase 2 increment 2.1; the evidence for the phase's exit
// criterion 10: "the owner's live :3777 is unchanged" after a restart).
//
//   node scripts/live-snapshot.mjs --out <file> [--port 3777] [--state-dir <d>]
//   node scripts/live-snapshot.mjs --diff <a> <b> [--allow key,key]
//
// A snapshot holds STABLE CONFIGURATION ONLY, with no counts and no card text:
//   config          GET /api/config minus the per-boot bootId, assetVersion and
//                   build (it includes Phase 0's `features` and Phase 1's
//                   `instance`);
//   slack           GET /api/slack/messages/status reduced to {configured,
//                   socketMode, socketDelivery.transport} (or {status} when it
//                   does not answer 200);
//   workspaceIds    GET /api/workspaces: the ids, sorted;
//   terminals       GET /api/terminals: [{id, host}], sorted by id;
//   settingsStatus  GET /api/settings/status's integration rows reduced to
//                   [{id, enabled, configured, credentialSource}], sorted by
//                   id (phase 2 increment 2.9a; never `health`, which is not
//                   configuration), null when the route answers 404 (a server
//                   from before 2.9a), {status} on any other failure.
// The ptyhost daemon count and the `[config] invalid` log check are separate
// steps of the same criterion (the runner's `rl snap`/`rl check` and a grep).
//
// It only makes GETs, and writes only --out (0600). From increment 2.13 on it
// sends the API token: with --state-dir, the `Name: value` lines of
// <state-dir>/api-token.header ride along as headers (never printed).
//
// --diff prints each differing path (`config.features.x: false -> true`) and
// exits 1 when any differs outside --allow. An allowed entry covers that path
// and everything under it; a bare key K (no dot) also covers config.K and
// config.features.K, like `rl check`'s additive keys. A section one snapshot
// lacks (one taken before 2.9a has no settingsStatus) diffs as (absent), each
// path reported, so 2.9a's first deploy allows `settingsStatus` with
// `integrations,firstRun`. Exit 0: no difference outside --allow. Exit 2:
// usage or an unreachable /api/config.
import fsSync from "node:fs";
import path from "node:path";
import { writeAtomicJson } from "../atomic-json.js";

function usage(message) {
  if (message) process.stderr.write(`live-snapshot: ${message}\n`);
  process.stderr.write(
    "usage: live-snapshot.mjs --out <file> [--port 3777] [--state-dir <dir>]\n" +
      "       live-snapshot.mjs --diff <a> <b> [--allow key,key]\n",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const args = { port: 3777, allow: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) usage(`${arg} needs a value`);
      i += 1;
      return argv[i];
    };
    if (arg === "--out") args.out = value();
    else if (arg === "--port") args.port = Number(value());
    else if (arg === "--state-dir") args.stateDir = value();
    else if (arg === "--diff") {
      args.diff = [value(), value()];
    } else if (arg === "--allow") {
      args.allow.push(...value().split(",").map((k) => k.trim()).filter(Boolean));
    } else usage(`unknown argument ${arg}`);
  }
  if (Boolean(args.out) === Boolean(args.diff)) usage("give exactly one of --out or --diff");
  if (args.out && (!Number.isInteger(args.port) || args.port <= 0 || args.port > 65535)) usage("--port must be a port number");
  return args;
}

// `Name: value` lines (curl's -H @file format). Missing or unreadable: none.
function tokenHeaders(stateDir) {
  if (!stateDir) return {};
  let text;
  try {
    text = fsSync.readFileSync(path.join(stateDir, "api-token.header"), "utf8");
  } catch {
    return {};
  }
  const headers = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (name && value) headers[name] = value;
  }
  return headers;
}

async function get(port, route, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { headers, signal: controller.signal });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // Not JSON: the status says enough.
    }
    return { status: res.status, json };
  } catch (error) {
    return { status: 0, json: null, error: error?.name || "error" };
  } finally {
    clearTimeout(timer);
  }
}

export async function takeSnapshot({ port = 3777, stateDir } = {}) {
  const headers = tokenHeaders(stateDir);
  const config = await get(port, "/api/config", headers);
  if (config.status !== 200 || !config.json || typeof config.json !== "object") {
    throw new Error(`/api/config on :${port} ${config.status ? `answered ${config.status}` : `did not answer (${config.error})`}`);
  }
  const { bootId: _bootId, assetVersion: _assetVersion, build: _build, ...stableConfig } = config.json;

  const slackRes = await get(port, "/api/slack/messages/status", headers);
  const slack =
    slackRes.status === 200 && slackRes.json
      ? {
          configured: slackRes.json.configured ?? null,
          socketMode: slackRes.json.socketMode ?? null,
          socketDelivery: { transport: slackRes.json.socketDelivery?.transport ?? null },
        }
      : { status: slackRes.status };

  const workspacesRes = await get(port, "/api/workspaces", headers);
  const workspaceIds =
    workspacesRes.status === 200 && Array.isArray(workspacesRes.json?.workspaces)
      ? workspacesRes.json.workspaces.map((w) => w?.id).filter((id) => typeof id === "string").sort()
      : { status: workspacesRes.status };

  const terminalsRes = await get(port, "/api/terminals", headers);
  const terminals =
    terminalsRes.status === 200 && Array.isArray(terminalsRes.json?.terminals)
      ? terminalsRes.json.terminals
          .map((t) => ({ id: t?.id ?? null, host: t?.host ?? null }))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      : { status: terminalsRes.status };

  const settingsRes = await get(port, "/api/settings/status", headers);
  const settingsStatus =
    settingsRes.status === 200 && Array.isArray(settingsRes.json?.integrations)
      ? settingsRes.json.integrations
          .map((r) => ({
            id: r?.id ?? null,
            enabled: r?.enabled ?? null,
            configured: r?.configured ?? null,
            credentialSource: r?.credentialSource ?? null,
          }))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      : settingsRes.status === 404
        ? null
        : { status: settingsRes.status };

  return { config: stableConfig, slack, workspaceIds, terminals, settingsStatus };
}

// A list of ids (workspaceIds) or of {id, ...} rows (terminals) is a set: its
// entries are keyed by id, so one added terminal is one changed path rather
// than a shift of every later index.
function keyedById(list) {
  if (list.length && list.every((v) => typeof v === "string")) {
    return new Map(list.map((id) => [id, true]));
  }
  if (list.length && list.every((v) => v && typeof v === "object" && typeof v.id === "string")) {
    return new Map(list.map(({ id, ...rest }) => [id, rest]));
  }
  return null;
}

// Every leaf as [path, value]; an empty object or array is a leaf of its own.
function leaves(value, prefix, out) {
  if (Array.isArray(value)) {
    const keyed = keyedById(value);
    if (keyed) {
      for (const [id, rest] of keyed) leaves(rest, `${prefix}[${id}]`, out);
      return out;
    }
  }
  if (value !== null && typeof value === "object") {
    const keys = Array.isArray(value) ? value.map((_, i) => i) : Object.keys(value).sort();
    if (!keys.length) {
      out.set(prefix, JSON.stringify(value));
      return out;
    }
    for (const key of keys) {
      const next = Array.isArray(value) ? `${prefix}[${key}]` : prefix ? `${prefix}.${key}` : String(key);
      leaves(value[key], next, out);
    }
    return out;
  }
  out.set(prefix, JSON.stringify(value));
  return out;
}

function covers(entry, candidate) {
  return candidate === entry || candidate.startsWith(`${entry}.`) || candidate.startsWith(`${entry}[`);
}

export function isAllowed(diffPath, allow) {
  return allow.some((entry) => {
    const forms = entry.includes(".") ? [entry] : [entry, `config.${entry}`, `config.features.${entry}`];
    return forms.some((form) => covers(form, diffPath));
  });
}

export function diffSnapshots(a, b, allow = []) {
  const left = leaves(a, "", new Map());
  const right = leaves(b, "", new Map());
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const changes = [];
  for (const p of paths) {
    const before = left.has(p) ? left.get(p) : "(absent)";
    const after = right.has(p) ? right.get(p) : "(absent)";
    if (before === after) continue;
    changes.push({ path: p, before, after, allowed: isAllowed(p, allow) });
  }
  return changes;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.out) {
    let snapshot;
    try {
      snapshot = await takeSnapshot({ port: args.port, stateDir: args.stateDir });
    } catch (error) {
      process.stderr.write(`live-snapshot: ${error.message}\n`);
      process.exit(2);
    }
    writeAtomicJson(path.resolve(args.out), snapshot, { mode: 0o600 });
    process.stdout.write(`live-snapshot: wrote ${args.out}\n`);
    return;
  }
  const [aPath, bPath] = args.diff;
  let a;
  let b;
  try {
    a = JSON.parse(fsSync.readFileSync(aPath, "utf8"));
    b = JSON.parse(fsSync.readFileSync(bPath, "utf8"));
  } catch (error) {
    usage(`could not read a snapshot (${error.code || error.name})`);
  }
  const changes = diffSnapshots(a, b, args.allow);
  for (const c of changes) {
    process.stdout.write(`${c.allowed ? "allowed " : ""}${c.path}: ${c.before} -> ${c.after}\n`);
  }
  process.exit(changes.some((c) => !c.allowed) ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("live-snapshot.mjs")) {
  main().catch((error) => {
    process.stderr.write(`live-snapshot: ${error?.message || error}\n`);
    process.exit(2);
  });
}
