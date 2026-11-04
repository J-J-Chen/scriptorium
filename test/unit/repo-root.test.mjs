// REPO_ROOT (config/paths.js, phase 4 increment 4.1): the walk-up to the
// nearest directory holding both package.json and server.js.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, findRepoRoot } from "../../config/paths.js";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-repo-root-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function tree(rel, files) {
  const dir = path.join(tmp, rel);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file), "");
  return dir;
}

test("REPO_ROOT is this checkout", () => {
  assert.equal(REPO_ROOT, path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
});

test("finds the root from a nested directory and from the root itself", () => {
  const root = tree("a", ["package.json", "server.js"]);
  const nested = tree("a/src/server/core", []);
  assert.equal(findRepoRoot(nested), root);
  assert.equal(findRepoRoot(root), root);
});

test("needs both files in one directory; the nearest such directory wins", () => {
  const outer = tree("b", ["package.json", "server.js"]);
  tree("b/pkg-only", ["package.json"]);
  tree("b/pkg-only/server-only", ["server.js"]);
  assert.equal(findRepoRoot(tree("b/pkg-only/server-only/x", [])), outer);
  const inner = tree("b/inner", ["package.json", "server.js"]);
  assert.equal(findRepoRoot(tree("b/inner/config", [])), inner);
});

test("throws, naming the start directory, when no directory up to / is a root", () => {
  const start = path.join(tmp, "c", "config");
  assert.throws(() => findRepoRoot(start, { exists: () => false }), {
    message: `cannot locate the checkout root from ${start}`,
  });
  const seen = [];
  assert.throws(() => findRepoRoot(start, { exists: (p) => (seen.push(path.dirname(p)), false) }));
  assert.equal(seen.at(-1), path.parse(start).root, "the walk reaches the filesystem root");
});
