// The file routes (phase 5 increment 5.5; docs/agents/foundation.md "The file
// sandbox and the app CSP"): one probe server (test/helpers/probe-server.mjs,
// the API token enforced) whose allowed roots are its HOME (a temp dir here)
// and <state dir>/workspaces, read through GET /api/files/list and
// /api/files/content (server.js assertFilePathAllowed).
//   - Inside a root: a directory lists (hidden names only with hidden=1, a
//     file resolves to its directory, fuzzy=1 indexes the tree), and a file
//     reads back byte for byte: text inline under the sandbox CSP, a binary as
//     an attachment, through a symlink that stays inside, and under the
//     workspaces root.
//   - The root wall: a path outside every root is 403, a relative one 400, a
//     `..` that climbs out is 403 (one that stays inside resolves).
//   - realpath: a symlink inside a root that points outside it (a file, a
//     directory, a path through it) is 403.
//   - The Phase 0 private list: inside a root, ~/.ssh, ~/.aws, ~/.netrc,
//     ~/.claude.json, a project's .env/.env.local/.env.<x>.local and a symlink
//     to a private file are 403 "This file is private."; .env.example reads.
//   - A missing file is 404, a directory is not content (400).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { tmpDir } from "../../scripts/probe-lib.mjs";
import { bootTestServer, isEnvelope } from "../helpers/probe-server.mjs";

const COVERS = ["GET /api/files/list", "GET /api/files/content"];

const fixtureRoot = tmpDir("files-suite", { reap: true });
const emptyEnv = path.join(fixtureRoot, "empty.env");
const home = path.join(fixtureRoot, "home");
const project = path.join(home, "acme");
const outside = path.join(fixtureRoot, "outside");
const at = (...parts) => path.join(project, ...parts);
const NOTES = "# Acme notes\n\nCafé ✓ — 日本語 · emoji 🚀\n";
const BINARY = Buffer.from(Array.from({ length: 256 }, (_v, i) => i));

function writeFixture(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
writeFixture(emptyEnv, "");
writeFixture(at("notes.md"), NOTES);
writeFixture(at("data.bin"), BINARY);
writeFixture(at("nested", "deep.txt"), "deep acme line\n");
writeFixture(at(".env"), "ACME_TOKEN=fixture\n");
writeFixture(at(".env.local"), "ACME_TOKEN=fixture\n");
writeFixture(at(".env.staging.local"), "ACME_TOKEN=fixture\n");
writeFixture(at(".env.example"), "ACME_TOKEN=\n");
writeFixture(path.join(home, ".ssh", "id_acme"), "fixture key\n");
writeFixture(path.join(home, ".aws", "credentials"), "[acme]\n");
writeFixture(path.join(home, ".netrc"), "machine example.com login ada\n");
writeFixture(path.join(home, ".claude.json"), "{}\n");
writeFixture(path.join(outside, "secret.txt"), "outside the roots\n");
fs.symlinkSync(at("notes.md"), at("notes-link.md"));
fs.symlinkSync(path.join(outside, "secret.txt"), at("escape.txt"));
fs.symlinkSync(outside, at("escape-dir"));
fs.symlinkSync(path.join(home, ".ssh", "id_acme"), at("key-link"));

const server = await bootTestServer({
  env: { REPORT_VIEWER_ENV_FILES: emptyEnv, HOME: home, REPORT_VIEWER_NOTIF_OS: "0" },
});
after(() => server.shutdown());

const list = (dir, query = "") => server.request("GET", `/api/files/list?path=${encodeURIComponent(dir)}${query}`);
const content = (file) => server.request("GET", `/api/files/content?path=${encodeURIComponent(file)}`);
const refused = (res, status, error) => {
  assert.equal(res.status, status, res.text);
  assert.ok(isEnvelope(res.json), res.text);
  if (error) assert.equal(res.json.error, error);
  assert.ok(!res.text.includes("ACME_TOKEN") && !res.text.includes("fixture key") && !res.text.includes("outside the roots"), res.text);
};
const OUTSIDE_ROOTS = "Path outside allowed roots";
const PRIVATE = "This file is private.";

test("every route this suite covers is one the server serves", async () => {
  const served = new Set((await server.request("GET", "/api/_test/routes")).json.routes.map((row) => `${row.method} ${row.path}`));
  assert.deepEqual(COVERS.filter((key) => !served.has(key)), []);
});

test("a directory inside a root lists its entries; hidden names only with hidden=1", async () => {
  const res = await list(project);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.path, project);
  assert.equal(res.json.parent, home);
  assert.equal(res.json.parentAllowed, true);
  const byName = Object.fromEntries(res.json.entries.map((entry) => [entry.name, entry]));
  assert.deepEqual(Object.keys(byName).sort(), ["data.bin", "escape-dir", "escape.txt", "key-link", "nested", "notes-link.md", "notes.md"]);
  assert.deepEqual({ type: byName["notes.md"].type, size: byName["notes.md"].size, path: byName["notes.md"].path }, {
    type: "file", size: Buffer.byteLength(NOTES), path: at("notes.md"),
  });
  assert.equal(byName.nested.type, "dir");

  const hidden = await list(project, "&hidden=1");
  assert.equal(hidden.status, 200, hidden.text);
  const names = hidden.json.entries.map((entry) => entry.name);
  for (const name of [".env", ".env.local", ".env.example"]) assert.ok(names.includes(name), `${name} in ${names}`);
});

test("a file resolves to its directory, no path lists HOME, and fuzzy=1 indexes the tree", async () => {
  const fromFile = await list(at("nested", "deep.txt"));
  assert.equal(fromFile.status, 200, fromFile.text);
  assert.equal(fromFile.json.path, at("nested"));
  assert.deepEqual(fromFile.json.entries.map((entry) => entry.name), ["deep.txt"]);

  const bare = await server.request("GET", "/api/files/list");
  assert.equal(bare.status, 200, bare.text);
  assert.equal(bare.json.path, home);
  assert.equal(bare.json.parentAllowed, false);

  const fuzzy = await list(project, "&fuzzy=1");
  assert.equal(fuzzy.status, 200, fuzzy.text);
  assert.equal(fuzzy.json.fuzzy, true);
  const rels = fuzzy.json.entries.map((entry) => entry.rel);
  for (const rel of ["data.bin", "nested/deep.txt", "notes.md"]) assert.ok(rels.includes(rel), `${rel} in ${rels}`);
});

test("a text file reads back byte for byte under the sandbox CSP", async () => {
  const res = await content(at("notes.md"));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.text, NOTES);
  assert.match(res.headers["content-type"], /^text\/markdown; charset=utf-8/);
  assert.match(res.headers["content-security-policy"], /^sandbox; default-src 'none'/);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["cache-control"], "no-store");

  const example = await content(at(".env.example"));
  assert.equal(example.status, 200, example.text);
  assert.equal(example.text, "ACME_TOKEN=\n");
});

test("a binary file downloads byte for byte as an attachment", async () => {
  // fetch, not the helper: the helper decodes the body as UTF-8.
  const res = await fetch(`http://127.0.0.1:${server.port}/api/files/content?path=${encodeURIComponent(at("data.bin"))}`, {
    headers: server.tokenHeaders(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.match(res.headers.get("content-disposition"), /^attachment; filename="data\.bin"/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), BINARY);
});

test("a symlink that stays inside the root reads its target; a file under the workspaces root reads", async () => {
  const linked = await content(at("notes-link.md"));
  assert.equal(linked.status, 200, linked.text);
  assert.equal(linked.text, NOTES);

  const created = await server.request("POST", "/api/workspaces/create", { json: { name: "acme-files" } });
  assert.equal(created.status, 200, created.text);
  const report = path.join(created.json.workspace.dir, "report.txt");
  fs.writeFileSync(report, "acme workspace report\n");
  const res = await content(report);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.text, "acme workspace report\n");
  const listed = await list(created.json.workspace.dir);
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.json.entries.map((entry) => entry.name), ["report.txt"]);
});

test("the root wall: outside every root is 403, a relative path 400", async () => {
  refused(await content(path.join(outside, "secret.txt")), 403, OUTSIDE_ROOTS);
  refused(await list(outside), 403, OUTSIDE_ROOTS);
  refused(await content("/etc/hosts"), 403, OUTSIDE_ROOTS);
  refused(await list("/"), 403, OUTSIDE_ROOTS);
  refused(await list(fixtureRoot), 403, OUTSIDE_ROOTS);
  const relative = await content("acme/notes.md");
  refused(relative, 400, "Path must be absolute.");
});

test("`..` that climbs out of the root is 403; one that stays inside resolves", async () => {
  refused(await content(`${project}/../../outside/secret.txt`), 403, OUTSIDE_ROOTS);
  refused(await list(`${home}/..`), 403, OUTSIDE_ROOTS);
  const inside = await content(`${project}/nested/../notes.md`);
  assert.equal(inside.status, 200, inside.text);
  assert.equal(inside.text, NOTES);
});

test("realpath: a symlink inside a root that points outside it is 403", async () => {
  refused(await content(at("escape.txt")), 403, OUTSIDE_ROOTS);
  refused(await list(at("escape.txt")), 403, OUTSIDE_ROOTS);
  refused(await list(at("escape-dir")), 403, OUTSIDE_ROOTS);
  refused(await content(at("escape-dir", "secret.txt")), 403, OUTSIDE_ROOTS);
});

test("the private list: keys, credentials and project dotenv files are refused inside a root", async () => {
  for (const file of [
    path.join(home, ".ssh", "id_acme"), path.join(home, ".aws", "credentials"), path.join(home, ".netrc"),
    path.join(home, ".claude.json"), at(".env"), at(".env.local"), at(".env.staging.local"), at("key-link"),
  ]) {
    refused(await content(file), 403, PRIVATE);
  }
  refused(await list(path.join(home, ".ssh")), 403, PRIVATE);
  refused(await list(path.join(home, ".aws")), 403, PRIVATE);
});

test("a missing file is 404 and a directory is not content", async () => {
  refused(await content(at("missing.md")), 404);
  assert.equal((await content(at("missing.md"))).json.code, "file_not_found");
  const missingDir = await list(at("missing-dir"));
  refused(missingDir, 404);
  assert.equal(missingDir.json.code, "path_not_found");
  const dir = await content(at("nested"));
  refused(dir, 400);
  assert.equal(dir.json.code, "path_is_directory");
});
