// jsconfig.json (phase 4 increment 4.4a): the TypeScript project 4.4b's
// `typecheck` runs (`npm test` runs it, and so does CI's unit job). Its `include` is scripts/source-globs.mjs's SERVER_GLOBS +
// FE_GLOBS in that order, so a glob added there (a moved module's new
// directory) is type-checked too. `strict` stays pinned off: TypeScript 6
// turned it on by default, and the ratchet's baseline (the audit's tsc
// --checkJs run) was measured without it. Pure: reads files, runs no tsc.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { FE_GLOBS, ROOT, SERVER_GLOBS } from "../../scripts/source-globs.mjs";

const config = JSON.parse(fs.readFileSync(path.join(ROOT, "jsconfig.json"), "utf8"));

test("include is SERVER_GLOBS + FE_GLOBS", () => {
  assert.deepEqual(config.include, [...SERVER_GLOBS, ...FE_GLOBS]);
  assert.equal(config.exclude, undefined, "an exclude replaces tsc's default node_modules exclude");
});

test("compiler options: JS only, nothing emitted, no per-file check yet, strict off", () => {
  assert.deepEqual(config.compilerOptions, {
    allowJs: true,
    checkJs: false,
    strict: false,
    noEmit: true,
    module: "nodenext",
    moduleResolution: "nodenext",
    target: "es2023",
    lib: ["es2023", "dom"],
    types: ["node"],
  });
});

test("package.json declares the compiler and the Node types as devDependencies", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.devDependencies?.typescript || "", /^~6\./, "typescript 6 (7 is the native port, with its own JS checking)");
  const floor = /\d+/.exec(pkg.engines?.node || "")?.[0];
  assert.match(pkg.devDependencies?.["@types/node"] || "", new RegExp(`^\\^${floor}\\.`), "the Node types of package.json's engines floor");
  assert.equal(pkg.dependencies?.typescript, undefined);
});

test("typecheck is tsc over jsconfig.json, and npm test and CI's unit job run it (4.4b)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts?.typecheck, "tsc -p jsconfig.json");
  assert.match(pkg.scripts?.test || "", /(?:^|&& )npm run typecheck &&/, "npm test runs it, no --if-present");
  const ci = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /^ {6}- run: npm run typecheck$/m, "ci.yml's unit job runs it, no --if-present");
});
