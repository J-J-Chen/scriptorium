#!/usr/bin/env node
// probe-xterm-internals.mjs — which files reach into xterm.js's private fields
// (phase 5 increment 5.24). Pure; unit tier.
//
// `_core`, `_renderService`, `_mouseService`, `_coreService` and
// `_bufferService` are not API: a 6.1.0-beta bump may rename them (beta.285
// moved mouse-event synthesis under `_core._mouseService`), and only the files
// below are held by the @xterm/* row's browser probes (terminal-backend.md).
// The set of source files (scripts/source-globs.mjs) that name one must be
// exactly this list: a new reader fails until it is added here with its
// fallback chain, and a file that stops reading them leaves the list.
import fs from "node:fs";
import path from "node:path";
import { check, finish } from "./probe-lib.mjs";
import { CJS_GLOBS, FE_GLOBS, ROOT, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const PRIVATE_FIELDS = /(?<![\w$])_(?:core|renderService|mouseService|coreService|bufferService)(?![\w$])/;
const SELF = "scripts/probe-xterm-internals.mjs";

const XTERM_INTERNALS_FILES = Object.freeze([
  // production: the browser viewer, the Reviews xterm and the server mirror
  "plugins/pr-reviews/client/legacy/pr-review-terminal.js",
  "public/app.js",
  "public/js/core/util.js",
  "public/js/terminals.js",
  "terminal-screen.js",
  // probes
  "scripts/probe-fe-smoke.mjs",
  "scripts/probe-lib.mjs",
  "scripts/probe-snapshot.mjs",
  "scripts/probe-terminal-output-browser.mjs",
  "scripts/probe-terminal-render-stalls.mjs",
]);

check("the pattern finds a private field and passes public names",
  PRIVATE_FIELDS.test("view.terminal._core._renderService._isPaused")
    && PRIVATE_FIELDS.test("term._core.mouseStateService")
    && !PRIVATE_FIELDS.test("term.buffer.active.getLine(0)")
    && !PRIVATE_FIELDS.test("const my_core = 1; obj.__core; x._coreServices"));

const scanned = listFiles([...SERVER_GLOBS, ...CJS_GLOBS, ...FE_GLOBS, ...SCRIPT_GLOBS]).filter((file) => file !== SELF);
check("the scan covers the source lists (server, FE, scripts)",
  ["server.js", "public/js/terminals.js", "scripts/probe-lib.mjs"].every((file) => scanned.includes(file)), `${scanned.length} files`);

const readers = scanned.filter((file) => PRIVATE_FIELDS.test(fs.readFileSync(path.join(ROOT, file), "utf8")));
const added = readers.filter((file) => !XTERM_INTERNALS_FILES.includes(file));
const gone = XTERM_INTERNALS_FILES.filter((file) => !readers.includes(file));
check("no new file reads xterm's private fields (add one here only with a fallback chain and the @xterm/* row's probes)",
  added.length === 0, added.join(", "));
check("every listed file still reads them (drop one that stopped)", gone.length === 0, gone.join(", "));

finish("probe-xterm-internals");
