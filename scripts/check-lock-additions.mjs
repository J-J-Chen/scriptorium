#!/usr/bin/env node
// A lockfile diff that may only ADD what it says it adds (phase 4 increment
// 4.2a). A dependency change edits package.json and package-lock.json with
// `npm install --package-lock-only` (the worktree's node_modules is the live
// install's), so nothing else checks that the resolution npm wrote left every
// other package where it was.
//
//   node scripts/check-lock-additions.mjs --base <ref> --allow <name>[,<name>…]
//
// It compares `git show <ref>:package-lock.json` with the working
// package-lock.json and exits 1, naming each problem, unless:
//   - lockfileVersion and every base `packages` entry other than "" are
//     byte-identical (none changed, none removed), except that npm's derived
//     dev/optional/devOptional/peer flags may move on an entry an allowed
//     package reaches;
//   - the root entry ("") changes only by the allowed names in its dependency
//     maps;
//   - every added entry is an allowed package (the entry the root resolves for
//     that name), or is reachable only through one (never from the root
//     without passing an allowed package).
// Exit 0 when it holds, 2 on a usage error or an unreadable lock.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

// The entry a package at `from` gets for `name`: the nearest
// <ancestor>/node_modules/<name>, as Node resolves it.
function resolveFrom(packages, from, name) {
  let dir = from;
  for (;;) {
    const key = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (Object.hasOwn(packages, key)) return key;
    if (!dir) return null;
    const at = dir.lastIndexOf("/node_modules/");
    dir = at < 0 ? "" : dir.slice(0, at);
  }
}

const depNames = (entry) => [...new Set(DEP_FIELDS.flatMap((field) => Object.keys(entry?.[field] || {})))];

// The root entry with the allowed names taken out of its dependency maps.
function rootWithout(entry, allow) {
  const copy = { ...entry };
  for (const field of DEP_FIELDS) {
    if (!copy[field]) continue;
    copy[field] = Object.fromEntries(Object.entries(copy[field]).filter(([name]) => !allow.has(name)));
  }
  return JSON.stringify(copy);
}

// npm's derived flags: whether only dev, optional or peer paths reach an
// entry. A new package that shares an existing one can flip them (a prod
// addition drops "dev"), with nothing moved.
const DERIVED_FLAGS = ["dev", "optional", "devOptional", "peer"];
const withoutFlags = (entry) => JSON.stringify(Object.fromEntries(Object.entries(entry || {}).filter(([field]) => !DERIVED_FLAGS.includes(field))));

// Every entry reachable from `starts`, never entering a key in `stop`.
function reach(packages, starts, stop = new Set()) {
  const seen = new Set();
  const stack = [...starts];
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key) || stop.has(key)) continue;
    seen.add(key);
    for (const name of depNames(packages[key])) {
      const dep = resolveFrom(packages, key, name);
      if (dep) stack.push(dep);
    }
  }
  return seen;
}

// base and head are parsed package-lock.json documents; allow is a list of
// package names. Returns the problems, [] when the diff only adds what it may.
export function checkLockAdditions(base, head, allow) {
  const allowed = new Set(allow);
  const problems = [];
  const basePackages = base?.packages || {};
  const headPackages = head?.packages || {};
  // An allowed package is the entry the root resolves for its name; a copy of
  // that name nested under another package is judged like any other entry.
  const allowedKeys = new Set([...allowed].map((name) => resolveFrom(headPackages, "", name)).filter(Boolean));
  // What the root reaches without entering an allowed package, and what the
  // allowed packages reach.
  const rootStarts = depNames(headPackages[""]).filter((name) => !allowed.has(name))
    .map((name) => resolveFrom(headPackages, "", name)).filter(Boolean);
  const reached = reach(headPackages, rootStarts, allowedKeys);
  const viaAllowed = reach(headPackages, allowedKeys);
  if (base?.lockfileVersion !== head?.lockfileVersion) {
    problems.push(`lockfileVersion changed: ${base?.lockfileVersion} -> ${head?.lockfileVersion}`);
  }
  for (const [key, entry] of Object.entries(basePackages)) {
    if (key === "") continue;
    if (!Object.hasOwn(headPackages, key)) problems.push(`${key}: removed`);
    else if (JSON.stringify(entry) === JSON.stringify(headPackages[key])) continue;
    // Only a derived flag moved, on an entry an allowed package now reaches.
    else if (viaAllowed.has(key) && withoutFlags(entry) === withoutFlags(headPackages[key])) continue;
    else problems.push(`${key}: changed`);
  }
  if (rootWithout(basePackages[""] || {}, allowed) !== rootWithout(headPackages[""] || {}, allowed)) {
    problems.push(`the root entry changed beyond the allowed names (${[...allowed].join(", ") || "none"})`);
  }
  for (const key of Object.keys(headPackages)) {
    if (key === "" || Object.hasOwn(basePackages, key) || allowedKeys.has(key)) continue;
    if (reached.has(key)) problems.push(`${key}: added, and reachable without an allowed package`);
    else if (!viaAllowed.has(key)) problems.push(`${key}: added, and no allowed package reaches it`);
  }
  return problems;
}

function usage(message) {
  if (message) console.error(`check-lock-additions: ${message}`);
  console.error("usage: node scripts/check-lock-additions.mjs --base <ref> --allow <name>[,<name>…]");
  process.exit(2);
}

function main(argv) {
  let baseRef = null;
  const allow = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") baseRef = argv[++i];
    else if (arg === "--allow") allow.push(...String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    else usage(`unknown argument ${arg}`);
  }
  if (!baseRef) usage("--base is required");
  let base;
  let head;
  try {
    base = JSON.parse(execFileSync("git", ["show", `${baseRef}:package-lock.json`], {
      cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    }));
  } catch (error) {
    usage(`cannot read ${baseRef}:package-lock.json (${String(error.stderr || error.message).trim().split("\n")[0]})`);
  }
  try {
    head = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
  } catch (error) {
    usage(`cannot read package-lock.json (${error.message})`);
  }
  const problems = checkLockAdditions(base, head, allow);
  if (problems.length) {
    for (const problem of problems) console.error(`check-lock-additions: ${problem}`);
    process.exit(1);
  }
  console.log(`check-lock-additions: ok against ${baseRef} (allowed: ${allow.join(", ") || "none"})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main(process.argv.slice(2));
