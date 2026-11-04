// shellQuote (phase 4 increment 4.8): the one POSIX single-quoting, replacing
// the copies in notification-os.js, viewer-bin.js, scripts/service-env.mjs,
// agent-resume.js and agent-launch.js. Fixtures pin the bytes; a /bin/sh round trip pins the meaning.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ROOT, SERVER_GLOBS, listFiles } from "../../scripts/source-globs.mjs";
import { shellQuote } from "../../src/server/core/shell.js";

const FIXTURES = [
  ["", "''"],
  ["plain", "'plain'"],
  ["two words", "'two words'"],
  ["it's", "'it'\\''s'"],
  ["''", "''\\'''\\'''"],
  ['say "hi"', `'say "hi"'`],
  ["$HOME $(id) `id`", "'$HOME $(id) `id`'"],
  ["back\\slash\\n", "'back\\slash\\n'"],
  ["line one\nline two", "'line one\nline two'"],
  ["tab\there", "'tab\there'"],
  ["glob * ? [a] ~ ; & | < > # !", "'glob * ? [a] ~ ; & | < > # !'"],
  ["unicode: café → 日本 🦊", "'unicode: café → 日本 🦊'"],
  ["/Users/Pat Example/My Notes/it's.md", "'/Users/Pat Example/My Notes/it'\\''s.md'"],
];

test("fixture strings quote to the pinned bytes", () => {
  for (const [input, expected] of FIXTURES) assert.equal(shellQuote(input), expected, JSON.stringify(input));
});

test("non-strings go through String()", () => {
  assert.equal(shellQuote(42), "'42'");
  assert.equal(shellQuote(null), "'null'");
  assert.equal(shellQuote(undefined), "'undefined'");
  assert.equal(shellQuote(false), "'false'");
});

test("each quoted word reads back through /bin/sh as exactly its input", () => {
  for (const [input] of FIXTURES) {
    const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${shellQuote(input)}`], { encoding: "utf8" });
    assert.equal(out, input, JSON.stringify(input));
  }
});

// The drift guard: server source quotes through shellQuote, never an inline
// copy of its '\'' replacement (probes and fixtures keep theirs on purpose).
test("no server module carries its own copy of the quoting", () => {
  const files = [...listFiles(SERVER_GLOBS), "scripts/service-env.mjs"];
  const copies = files.filter((file) => file !== "src/server/core/shell.js"
    && /["'`]'\\\\''["'`]/.test(fs.readFileSync(path.join(ROOT, file), "utf8")));
  assert.deepEqual(copies, [], "import shellQuote from src/server/core/shell.js (plugins: plugin-sdk.js)");
});
