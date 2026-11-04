#!/usr/bin/env node
// probe-xterm-pins.mjs — the @xterm/* pins are a VS Code stable release's
// (phase 5 increment 5.24). Pure; unit tier.
//
// test/fixtures/xterm-vscode-stable.json names the VS Code tag the pins come
// from and each exact version. package.json's dependencies, the lock's root
// entry and every node_modules/@xterm/<name> entry in package-lock.json must
// name exactly those: a range, a stray or missing @xterm package, a second
// nested copy, a downgrade to npm's `latest` (6.0.0) or a half-done bump fails
// here. It never compares build numbers: each @xterm package counts its own
// (VS Code 1.139.1 pairs xterm .304 with headless .303, one commit).
// scripts/sync-xterm-from-vscode.mjs <tag>, the only writer, matches them by
// the registry's gitHead (headless and addon-fit come from xterm's commit) and
// rewrites the pins and the fixture; the bump itself runs terminal-backend.md's
// @xterm/* row. Fixture cases below show each kind of drift fails.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const isXterm = (name) => name.startsWith("@xterm/");

// Every way package.json and its lock differ from the fixture, as sentences.
function xtermPinProblems({ pkg, lock, fixture }) {
  const problems = [];
  const pins = fixture?.pins ?? {};
  const names = Object.keys(pins).sort();
  if (!/^\d+\.\d+\.\d+$/.test(String(fixture?.vscode ?? ""))) {
    problems.push(`the fixture's vscode is not a release tag: ${fixture?.vscode}`);
  }
  if (!names.length || !names.every(isXterm)) {
    problems.push(`the fixture's pins are not @xterm/* packages: ${names.join(", ") || "(none)"}`);
  }
  for (const field of DEP_FIELDS) {
    const declared = Object.entries(pkg?.[field] ?? {}).filter(([name]) => isXterm(name));
    for (const [name, spec] of declared) {
      if (field !== "dependencies") problems.push(`package.json ${field} declares ${name}: @xterm/* are production dependencies`);
      else if (!Object.hasOwn(pins, name)) problems.push(`package.json declares ${name}, which the fixture does not pin`);
      else if (spec !== pins[name]) problems.push(`package.json pins ${name} at "${spec}", the fixture at ${pins[name]}`);
    }
  }
  for (const name of names) {
    if (!Object.hasOwn(pkg?.dependencies ?? {}, name)) problems.push(`package.json does not declare ${name}`);
  }
  const packages = lock?.packages ?? {};
  const rootDeps = packages[""]?.dependencies ?? {};
  for (const name of new Set([...names, ...Object.keys(rootDeps).filter(isXterm)])) {
    if (rootDeps[name] !== pins[name]) {
      problems.push(`the lock's root entry has ${name} "${rootDeps[name] ?? "(none)"}", the fixture ${pins[name] ?? "(none)"}`);
    }
  }
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf("node_modules/@xterm/");
    if (at < 0) continue;
    const name = key.slice(at + "node_modules/".length);
    if (at > 0) problems.push(`the lock has a nested copy ${key} (${entry.version}): one @xterm/* install only`);
    else if (entry.version !== pins[name]) {
      problems.push(`the lock resolves ${name} to ${entry.version}, the fixture pins ${pins[name] ?? "(none)"}`);
    }
  }
  for (const name of names) {
    if (!packages[`node_modules/${name}`]) problems.push(`the lock has no node_modules/${name}`);
  }
  return problems;
}

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const fixture = readJson("test/fixtures/xterm-vscode-stable.json");

const real = xtermPinProblems({ pkg, lock, fixture });
check(`package.json and package-lock.json pin @xterm/* exactly as VS Code ${fixture.vscode} (test/fixtures/xterm-vscode-stable.json)`,
  real.length === 0, real.join("; "));
check("the fixture pins the FE (@xterm/xterm) and the server mirror (@xterm/headless)",
  Boolean(fixture.pins?.["@xterm/xterm"] && fixture.pins["@xterm/headless"]), JSON.stringify(fixture.pins));

// Fixture cases: each drift is reported.
const clone = (value) => JSON.parse(JSON.stringify(value));
const drifts = {
  "a package.json pin that differs": ({ pkg: p }) => { p.dependencies["@xterm/addon-fit"] = "0.12.0-beta.284"; },
  "a caret range": ({ pkg: p }) => { p.dependencies["@xterm/xterm"] = `^${p.dependencies["@xterm/xterm"]}`; },
  "a downgrade to npm's latest in package.json and the lock": ({ pkg: p, lock: l }) => {
    p.dependencies["@xterm/xterm"] = "6.0.0";
    l.packages[""].dependencies["@xterm/xterm"] = "6.0.0";
    l.packages["node_modules/@xterm/xterm"].version = "6.0.0";
  },
  "a lock that resolves another version": ({ lock: l }) => { l.packages["node_modules/@xterm/headless"].version = "6.1.0-beta.999"; },
  "a stray @xterm package": ({ pkg: p }) => { p.dependencies["@xterm/addon-search"] = "0.17.0-beta.285"; },
  "a missing pin": ({ pkg: p }) => { delete p.dependencies["@xterm/addon-serialize"]; },
  "an @xterm package in devDependencies": ({ pkg: p }) => { p.devDependencies = { ...p.devDependencies, "@xterm/addon-image": "0.10.0-beta.285" }; },
  "a nested second copy in the lock": ({ lock: l }) => {
    l.packages["node_modules/some-dep/node_modules/@xterm/xterm"] = { version: "5.5.0" };
  },
  "a fixture without a release tag": ({ fixture: f }) => { f.vscode = "main"; },
};
for (const [label, mutate] of Object.entries(drifts)) {
  const tree = { pkg: clone(pkg), lock: clone(lock), fixture: clone(fixture) };
  mutate(tree);
  const problems = xtermPinProblems(tree);
  check(`fixture case: ${label} fails`, problems.length > 0, problems.join("; ") || "no problem reported");
}

finish("probe-xterm-pins");
