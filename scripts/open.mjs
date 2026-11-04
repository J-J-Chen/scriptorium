#!/usr/bin/env node
// open.mjs (`npm run open`, phase 2 increment 2.14): opens an authorized tab
// on a server that enforces the API token (api-token.js; docs/agents/api-auth.md).
//
//   npm run open -- [--print] [--state-dir <dir>] [--port <port>] [--host <name>]
//
// It mints a 32-byte launch nonce and appends its sha256, good for 60 s, to
// STATE_DIR/api-launch.json (0600, under its lock; the file never holds the
// nonce), then opens http://<host>:<PORT>/?launch=<nonce> in the default
// browser (macOS `open`, Linux `xdg-open`), or prints that URL with --print
// (another browser's address bar, or a headless check's first goto; good
// once, for 60 s). The server matches the hash, deletes the entry, sets the
// token cookie and redirects to `/`. The cookie belongs to the host name the
// link names (--host, default localhost: 127.0.0.1 or a SCRIPTORIUM_BASE_URL
// name is authorized with its own run; the server's Host check refuses a
// name it does not answer).
//
// The state dir: --state-dir, else SCRIPTORIUM_STATE_DIR (REPORT_VIEWER_ too;
// two different values are a usage error), else config.js's own STATE_DIR,
// imported with its env files set to an empty list (no .env file is read).
// The port: the state dir's live server.lock; --port only checks it (a nonce
// minted in one state dir is useless to a server on another).
//
// Exit codes: 0 opened (or printed); 1 no live server.lock in the state dir, a
// nonce that could not be written, or a browser that did not open; 2 a usage
// error, or a --port the lock does not name.
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintLaunchNonce } from "../api-token.js";
import { INSTANCE_LOCK_FILE, holderState } from "../instance-lock.js";

const USAGE = "usage: npm run open -- [--print] [--state-dir <dir>] [--port <port>] [--host <name>]";
const OPTIONS = ["print", "state-dir", "port", "host"];
// A DNS name, an IPv4 address or a bracketed IPv6 one (no port, no path).
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])$/i;

function usage(message) {
  process.stderr.write(`open: ${message}\n${USAGE}\n`);
  return 2;
}

// Options typed before npm's `--` reach npm as its own config, never argv
// (npm_config_<name>), and the tab would open on the defaults.
function npmAteOptions(env = process.env) {
  if (env.npm_lifecycle_event !== "open") return [];
  return OPTIONS.filter((key) => env[`npm_config_${key.replace(/-/g, "_")}`] !== undefined);
}

export function parseArgs(argv) {
  const opts = { print: false, stateDir: null, port: null, host: "localhost" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--print") opts.print = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--state-dir" || arg === "--port" || arg === "--host") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${arg} needs a value` };
      i += 1;
      if (arg === "--state-dir") opts.stateDir = value;
      else if (arg === "--host") {
        if (value.length > 253 || !HOST_RE.test(value)) return { error: `--host ${value} is not a host name` };
        opts.host = value.toLowerCase();
      } else if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) return { error: `--port ${value} is not a port` };
      else opts.port = Number(value);
    } else return { error: `unknown argument ${arg}` };
  }
  return opts;
}

async function resolveStateDir(explicit, env = process.env) {
  if (explicit) return path.resolve(explicit);
  const canonical = env.SCRIPTORIUM_STATE_DIR;
  const legacy = env.REPORT_VIEWER_STATE_DIR;
  if (canonical && legacy && canonical !== legacy) {
    throw Object.assign(new Error("SCRIPTORIUM_STATE_DIR and REPORT_VIEWER_STATE_DIR differ; unset one or make them equal"), { usage: true });
  }
  if (canonical || legacy) return path.resolve(canonical || legacy);
  process.env.SCRIPTORIUM_ENV_FILES = path.delimiter;
  process.env.REPORT_VIEWER_ENV_FILES = path.delimiter;
  const config = await import("../config.js");
  return config.STATE_DIR;
}

// The port a live server.lock names: {port} or {error}.
function lockPort(stateDir) {
  const lockPath = path.join(stateDir, INSTANCE_LOCK_FILE);
  let holder;
  try {
    holder = JSON.parse(fsSync.readFileSync(lockPath, "utf8"));
  } catch (error) {
    return { error: error?.code === "ENOENT" ? `no server is running on ${stateDir} (no ${INSTANCE_LOCK_FILE}); start it, or pass its --state-dir`
      : `${lockPath} does not parse; is a server running on ${stateDir}?` };
  }
  if (!Number.isInteger(holder?.port)) return { error: `${lockPath} names no port; is a server running on ${stateDir}?` };
  if (holderState(holder) !== "live") return { error: `the server on ${stateDir} (pid ${holder.pid}) is not running; start it, or pass its --state-dir` };
  return { port: holder.port };
}

function openInBrowser(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : null;
  if (!command) return `no browser opener on ${process.platform}; use --print`;
  const result = spawnSync(command, [url], { stdio: "ignore" });
  if (result.error || result.status !== 0) return `${command} failed (${result.error?.code || `exit ${result.status}`}); use --print`;
  return null;
}

export async function main(argv) {
  const eaten = npmAteOptions();
  if (eaten.length) {
    return usage(`npm took ${eaten.map((key) => `--${key}`).join(", ")} as its own config, so it never got here; options go after --`);
  }
  const opts = parseArgs(argv);
  if (opts.error) return usage(opts.error);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let stateDir;
  try {
    stateDir = await resolveStateDir(opts.stateDir);
  } catch (error) {
    if (error?.usage) return usage(error.message);
    process.stderr.write(`open: could not resolve the state dir (${error?.message || error})\n`);
    return 1;
  }
  const found = lockPort(stateDir);
  if (found.error) {
    process.stderr.write(`open: ${found.error}\n`);
    return 1;
  }
  if (opts.port !== null && opts.port !== found.port) {
    return usage(`the server on ${stateDir} listens on port ${found.port}, not ${opts.port}; pass the --state-dir of the server on ${opts.port}`);
  }
  const { port } = found;
  let nonce;
  try {
    nonce = mintLaunchNonce(stateDir);
  } catch (error) {
    process.stderr.write(`open: could not write ${path.join(stateDir, "api-launch.json")} (${error?.code || error?.message || "error"})\n`);
    return 1;
  }
  const origin = `http://${opts.host}:${port}`;
  const url = `${origin}/?launch=${nonce}`;
  if (opts.print) {
    process.stdout.write(`${url}\n`);
    return 0;
  }
  const failed = openInBrowser(url);
  if (failed) {
    process.stderr.write(`open: ${failed}\n`);
    return 1;
  }
  process.stdout.write(`open: opened an authorized tab on ${origin}/ (the link works once, for 60 s)\n`);
  return 0;
}

// Run only as the entry (an import runs nothing), compared by realpath.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fsSync.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) process.exitCode = await main(process.argv.slice(2));
