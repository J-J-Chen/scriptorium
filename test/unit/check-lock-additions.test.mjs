// scripts/check-lock-additions.mjs (phase 4 increment 4.2a): a lockfile diff
// may only add the allowed packages and what only they reach.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkLockAdditions } from "../../scripts/check-lock-additions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// A small lock: the root depends on acme-app (prod) and acme-lint (dev);
// acme-lint depends on acme-parser.
function baseLock() {
  return {
    name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true,
    packages: {
      "": {
        name: "fixture", version: "1.0.0",
        dependencies: { "acme-app": "^1.0.0" },
        devDependencies: { "acme-lint": "^2.0.0" },
      },
      "node_modules/acme-app": { version: "1.0.0", license: "MIT" },
      "node_modules/acme-lint": { version: "2.0.0", dev: true, dependencies: { "acme-parser": "^3.0.0" } },
      "node_modules/acme-parser": { version: "3.0.0", dev: true },
    },
  };
}
const clone = (value) => JSON.parse(JSON.stringify(value));

test("declaring a package the lock already resolves changes only the root and passes", () => {
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-parser"] = "^3.0.0";
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-parser"]), []);
});

test("an added leaf the allowed package brings passes", () => {
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dev: true, dependencies: { "acme-leaf": "^1.0.0" } };
  head.packages["node_modules/acme-leaf"] = { version: "1.0.0", dev: true };
  head.packages["node_modules/acme-new/node_modules/acme-nested"] = { version: "1.0.0", dev: true };
  head.packages["node_modules/acme-new"].dependencies["acme-nested"] = "^1.0.0";
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-new"]), []);
});

test("a changed version of an existing entry fails", () => {
  const head = clone(baseLock());
  head.packages["node_modules/acme-parser"].version = "3.0.1";
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-parser"]), ["node_modules/acme-parser: changed"]);
});

test("a removed entry fails", () => {
  const head = clone(baseLock());
  delete head.packages["node_modules/acme-app"];
  head.packages[""].dependencies = {};
  const problems = checkLockAdditions(baseLock(), head, []);
  assert.ok(problems.includes("node_modules/acme-app: removed"), problems.join("; "));
});

test("an unrelated addition fails", () => {
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dev: true };
  head.packages["node_modules/acme-stray"] = { version: "1.0.0", dev: true };
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-new"]),
    ["node_modules/acme-stray: added, and no allowed package reaches it"]);
});

test("an addition an existing package now resolves to fails, even if the allowed one needs it too", () => {
  // A re-resolution: acme-lint (unchanged) now gets a nested acme-parser
  // instead of the hoisted one, which the allowed acme-new also uses.
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dev: true, dependencies: { "acme-parser": "^4.0.0" } };
  head.packages["node_modules/acme-lint/node_modules/acme-parser"] = { version: "3.0.1", dev: true };
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-new"]),
    ["node_modules/acme-lint/node_modules/acme-parser: added, and reachable without an allowed package"]);
});

test("a derived flag moving on an entry the allowed package now shares passes", () => {
  // A prod addition that uses the dev-only acme-parser: npm drops its "dev".
  const head = clone(baseLock());
  head.packages[""].dependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dependencies: { "acme-parser": "^3.0.0" } };
  delete head.packages["node_modules/acme-parser"].dev;
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-new"]), []);
});

test("a derived flag moving on an entry no allowed package reaches fails", () => {
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dev: true };
  delete head.packages["node_modules/acme-parser"].dev;
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-new"]), ["node_modules/acme-parser: changed"]);
});

test("a copy of an allowed name nested under an existing package is judged like any addition", () => {
  // acme-lint (unchanged) now resolves its own acme-new copy, which brings a new package.
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-new"] = "^1.0.0";
  head.packages["node_modules/acme-new"] = { version: "1.0.0", dev: true };
  head.packages["node_modules/acme-lint/node_modules/acme-parser"] = {
    version: "3.0.0", dev: true, dependencies: { "acme-stray": "^1.0.0" },
  };
  head.packages["node_modules/acme-lint/node_modules/acme-stray"] = { version: "1.0.0", dev: true };
  const problems = checkLockAdditions(baseLock(), head, ["acme-new", "acme-parser"]);
  assert.deepEqual(problems.sort(), [
    "node_modules/acme-lint/node_modules/acme-parser: added, and reachable without an allowed package",
    "node_modules/acme-lint/node_modules/acme-stray: added, and reachable without an allowed package",
  ]);
});

test("a root change beyond the allowed names fails", () => {
  const head = clone(baseLock());
  head.packages[""].devDependencies["acme-parser"] = "^3.0.0";
  head.packages[""].dependencies["acme-app"] = "^1.1.0";
  assert.deepEqual(checkLockAdditions(baseLock(), head, ["acme-parser"]),
    ["the root entry changed beyond the allowed names (acme-parser)"]);
});

test("a lockfileVersion change fails", () => {
  const head = clone(baseLock());
  head.lockfileVersion = 2;
  assert.deepEqual(checkLockAdditions(baseLock(), head, []), ["lockfileVersion changed: 3 -> 2"]);
});

test("the CLI: a bad base exits 2, an unknown argument exits 2", () => {
  const run = (...args) => {
    try {
      execFileSync(process.execPath, [path.join(ROOT, "scripts", "check-lock-additions.mjs"), ...args], { stdio: "pipe" });
      return 0;
    } catch (error) {
      return error.status;
    }
  };
  assert.equal(run("--base", "no-such-ref-4-2a", "--allow", "acorn"), 2);
  assert.equal(run("--frobnicate"), 2);
  assert.equal(run(), 2);
});
