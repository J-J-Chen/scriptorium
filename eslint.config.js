// @ts-check
// Flat ESLint config — the STATIC layer of the verification net.
//
// Its first job: `no-undef`. A function referencing a symbol that wasn't imported
// is a ReferenceError that only fires when that path runs, so a smoke test or
// an integration probe can miss it; `no-undef` flags every such reference
// STATICALLY, across all code paths, the moment it appears. It began as the net
// under the 2026-06 app.js modularization (FE only) and was extended on
// 2026-09-16 to the server side: root `*.js` (server.js + every backend module)
// and `scripts/**/*.mjs` (the probes), which had no static check at all before.
//
// The globs come from scripts/source-globs.mjs (phase 4 increment 4.1), the one
// list package.json's lint scripts and the source scanners share. Five blocks:
//   - FE_GLOBS (public/**, shared/**) browser globals + the vendor libs that load
//                                    as classic <script>s (Terminal/marked/…)
//   - SERVER_GLOBS                   Node globals only (root *.js, config/**,
//                                    src/**, the plugins' server side)
//   - the relay Worker (cloudflare/slack-relay/src/**, inside SERVER_GLOBS):
//                                    only globals both workerd and Node have,
//                                    and no `console`, so a log line in the
//                                    Worker is a lint error.
//   - CJS_GLOBS (scripts/shims/*.cjs) CommonJS with Node globals: the hook code
//                                    the agents run.
//   - SCRIPT_GLOBS                   Node globals + browser globals, because the
//                                    puppeteer probes embed page.evaluate(() =>
//                                    document…) closures that run in the page.
// `npm run lint` = the FE block (part of gate:fe); `npm run lint:server` = the
// other four; `npm test` runs both.
//
// The rules (phase 4 increment 4.2): ESLint's recommended set (RECOMMENDED,
// written by scripts/gen-eslint-recommended.mjs, so no @eslint/js), with
// no-empty (catch blocks too), prefer-const, no-unused-vars as an error,
// complexity <= 25 and functions <= 150 lines in every block, plus no-console
// in the Node server block. The offenders that predate a rule are bulk-
// suppressed in eslint-suppressions.json (nine rules; ESLint reads it from its
// cwd, and fails on a suppression nothing needs any more: fix an offender,
// then `npx eslint --prune-suppressions <globs>` in the same commit);
// probe-lint-ratchet fails when those rules' suppressions, eslint-disable
// lines or inline `/* eslint <rule>: */` configs grow. The server blocks also
// hold one fs naming: node:fs's default import is fsSync, node:fs/promises's
// is fs.
//
// The FE calls the server only through public/js/core/api.js apiFetch (phase 4
// increment 4.5a): a bare `fetch` (no-restricted-globals, scope-aware, so a
// local fetchImpl is not it) or window/globalThis/self.fetch
// (no-restricted-properties) is an error everywhere in FE_GLOBS but api.js
// itself. The calls that predate the ban are bulk-suppressed and ratcheted
// (no-restricted-globals); a property call is never suppressed.
//
// The FE renders markup through public/js/core/html.js (lit-html templates:
// values are text, a re-render keeps the focused node; phase 4 increment
// 4.31c): an assignment to .innerHTML or .outerHTML (=, +=, a literal computed
// key) or any insertAdjacentHTML is a no-restricted-syntax error everywhere in
// FE_GLOBS. The sinks that predate the ban are bulk-suppressed and ratcheted
// under that rule id, so their total may only shrink; a clear is
// replaceChildren().
//
// The server block also bans `process.env` (phase 2 increment 2.12): a server
// module reads config through config/env.js (readRow, readRowText, rawEnv,
// envWithRows) and its config/schema.js row. An env file's values never reach
// process.env, so a module that read one there would see it unset. config/**
// (env.js, and file-lock.js's `ps` PATH) and restart-preflight.js (node built-ins
// only: it reads the env it was launched with, which the Restart route builds
// with childEnv's `self` purpose) are exempt; scripts/**, cloudflare/** and
// public/** are outside the rule.
//
// On top of the server block, the plugin
// timer block (phase 3 increment 3.3, docs/agents/plugins.md): a plugin's
// server code may not reach a bare setTimeout/setInterval (the global, through
// globalThis or global, or node:timers): its timers go through ctx.timers,
// which the plugin host clears on stop and counts in /api/plugins. Every file
// under plugins/*/server/ is held to it, so a new one is from its first line;
// a module a move brings in keeps its DI timer seams until Phase 4 and is
// listed in PLUGIN_TIMER_EXEMPT. probe-plugin-layering lints a sample file
// through this config, so the block cannot silently match nothing.
import { CJS_GLOBS, EXEMPT, FE_GLOBS, SCRIPT_GLOBS, SERVER_GLOBS } from "./scripts/source-globs.mjs";

const WORKER_GLOBS = SERVER_GLOBS.filter((glob) => glob.startsWith("cloudflare/"));

// Modules moved into plugins/<id>/server/ with their bare timers (repo-relative,
// one line each with the increment that moved it); never a file written new.
const PLUGIN_TIMER_EXEMPT = [
  "plugins/slack/server/slack-api.js", // 3.19
  "plugins/slack/server/slack-directory.js", // 3.19
  "plugins/slack/server/slack-events-relay.js", // 3.19
  "plugins/slack/server/slack-message-service.js", // 3.19
  "plugins/slack/server/slack-notifications.js", // 3.19
  "plugins/slack/server/slack-rate-pacer.js", // 3.19
  "plugins/slack/server/slack-search-service.js", // 3.19
  "plugins/slack/server/slack-socket-heartbeat.js", // 3.19
  "plugins/slack/server/slack-socket-supervisor.js", // 3.19
  "plugins/slack/server/slack-wake-manager.js", // 3.19
  "plugins/requests/server/requests.js", // 3.17
  "plugins/usage/server/usage.js", // 3.9 (server.js's usage block, moved in whole)
  "plugins/window-descriptions/server/window-description.js", // 3.14
  "plugins/window-descriptions/server/window-description-claude.js", // 3.14
  "plugins/pr-reviews/server/pr-review-agent-settings.js", // 3.15
  "plugins/pr-reviews/server/pr-review-github.js", // 3.15
  "plugins/pr-reviews/server/pr-review-service.js", // 3.15
  "plugins/report-watcher/server/report-watcher.js", // 3.13
  "plugins/cswap-accounts/server/claude-account-credentials.js", // 3.18
  "plugins/cswap-accounts/server/claude-login-profile.js", // 3.18
  "plugins/linear/server/linear-reactions.js", // 3.11
  "plugins/cswap-accounts/server/claude-session-service.js", // 3.18
];
const TIMER_NAMES = ["setTimeout", "setInterval"];
const TIMER_MODULES = ["timers", "node:timers", "timers/promises", "node:timers/promises"];
const timerMessage = (what) => `A plugin's timers go through ctx.timers (cleared when the plugin stops), not ${what}. `
  + "A module moved in keeps its timers until Phase 4: list it in eslint.config.js PLUGIN_TIMER_EXEMPT.";

const browserGlobals = {
  window: "readonly", document: "readonly", console: "readonly", navigator: "readonly",
  location: "readonly", history: "readonly", localStorage: "readonly", sessionStorage: "readonly",
  fetch: "readonly", WebSocket: "readonly", EventSource: "readonly", Notification: "readonly",
  setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
  requestAnimationFrame: "readonly", cancelAnimationFrame: "readonly", requestIdleCallback: "readonly",
  queueMicrotask: "readonly", structuredClone: "readonly", reportError: "readonly",
  URL: "readonly", URLSearchParams: "readonly", Blob: "readonly", File: "readonly", FileReader: "readonly",
  FormData: "readonly", Image: "readonly", Audio: "readonly", DOMParser: "readonly", XMLHttpRequest: "readonly",
  CustomEvent: "readonly", Event: "readonly", KeyboardEvent: "readonly", MouseEvent: "readonly",
  PointerEvent: "readonly", DragEvent: "readonly", WheelEvent: "readonly", ClipboardEvent: "readonly",
  InputEvent: "readonly", FocusEvent: "readonly", MessageEvent: "readonly", CloseEvent: "readonly",
  EventTarget: "readonly", DOMException: "readonly",
  MutationObserver: "readonly", ResizeObserver: "readonly", IntersectionObserver: "readonly",
  getComputedStyle: "readonly", matchMedia: "readonly", screen: "readonly", performance: "readonly",
  atob: "readonly", btoa: "readonly", crypto: "readonly", alert: "readonly", confirm: "readonly", prompt: "readonly",
  HTMLElement: "readonly", Element: "readonly", Node: "readonly", NodeList: "readonly", Text: "readonly",
  NodeFilter: "readonly", CSS: "readonly",
  AbortController: "readonly", AbortSignal: "readonly", TextEncoder: "readonly", TextDecoder: "readonly", DataTransfer: "readonly",
};

const vendorGlobals = {
  // classic <script>s before the module entry:
  Terminal: "readonly", FitAddon: "readonly", WebglAddon: "readonly", marked: "readonly", DOMPurify: "readonly",
};

const nodeGlobals = {
  process: "readonly", console: "readonly", Buffer: "readonly", globalThis: "readonly",
  URL: "readonly", URLSearchParams: "readonly", TextEncoder: "readonly", TextDecoder: "readonly",
  setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly",
  setImmediate: "readonly", clearImmediate: "readonly", queueMicrotask: "readonly", structuredClone: "readonly",
  fetch: "readonly", AbortController: "readonly", AbortSignal: "readonly", Headers: "readonly",
  Request: "readonly", Response: "readonly", FormData: "readonly", Blob: "readonly", File: "readonly",
  WebSocket: "readonly", MessageEvent: "readonly", EventTarget: "readonly", Event: "readonly",
  DOMException: "readonly", performance: "readonly", crypto: "readonly", atob: "readonly", btoa: "readonly",
  Intl: "readonly",
};

// Shared by workerd and Node (probe-slack-relay-worker imports the Worker).
// workerd-only names (WebSocketPair, …) are reached through globalThis.
const workerGlobals = {
  Response: "readonly", Request: "readonly", Headers: "readonly", URL: "readonly", URLSearchParams: "readonly",
  TextEncoder: "readonly", TextDecoder: "readonly", crypto: "readonly", globalThis: "readonly",
  structuredClone: "readonly", fetch: "readonly", AbortController: "readonly", AbortSignal: "readonly",
  atob: "readonly", btoa: "readonly",
};

// The 2.12 ban: `process.env` read directly (a member read, computed with a
// string or a template, `{...process.env}`, a default parameter, a
// destructuring `const { HOME } = process.env`, `globalThis.process.env`), the
// `env` destructured out of `process` (a declaration, an assignment or a
// parameter default), `process` aliased to another name, and any import of
// `process`/`node:process` (its `env` export, default or namespace).
export const PROCESS_ENV_MESSAGE =
  "Read config through config/env.js (readRow, rawEnv, envWithRows) and its config/schema.js row, never process.env: " +
  "an env file's values are not in it (phase 2 increment 2.12).";
const processEnvBan = [
  "MemberExpression[object.name='process'][property.name='env']",
  "MemberExpression[object.name='process'][computed=true][property.value='env']",
  "MemberExpression[object.name='process'][computed=true][property.type='TemplateLiteral']",
  "MemberExpression[object.type='MemberExpression'][object.property.name='process'][property.name='env']",
  "VariableDeclarator[init.name='process'] > ObjectPattern > Property[key.name='env']",
  "AssignmentExpression[right.name='process'] > ObjectPattern > Property[key.name='env']",
  "AssignmentPattern[right.name='process'] > ObjectPattern > Property[key.name='env']",
  "VariableDeclarator[init.name='process'][id.type='Identifier']",
  "ImportDeclaration[source.value=/^(node:)?process$/]",
  "ImportExpression[source.value=/^(node:)?process$/]",
].map((selector) => ({ selector, message: PROCESS_ENV_MESSAGE }));

// One name per module across the server (4.2): node:fs's default (or
// namespace, or `default as`) import is fsSync, node:fs/promises's is fs.
const FS_NAMES = [["fsSync", "node:fs", "(node:)?fs"], ["fs", "node:fs/promises", "(node:)?fs\\/promises"]];
const fsNaming = FS_NAMES.flatMap(([name, module, source]) => [
  `ImportDeclaration[source.value=/^${source}$/] > :matches(ImportDefaultSpecifier, ImportNamespaceSpecifier)[local.name!='${name}']`,
  `ImportDeclaration[source.value=/^${source}$/] > ImportSpecifier[imported.name='default'][local.name!='${name}']`,
].map((selector) => ({ selector, message: `Import ${module} as ${name}: one name per fs module across the server (4.2).` })));

// BEGIN RECOMMENDED: ESLint 10.5.0's recommended set (64 rules), written by
// `node scripts/gen-eslint-recommended.mjs --write`; never edit it by hand.
const RECOMMENDED = {
  "constructor-super": "error", "for-direction": "error", "getter-return": "error",
  "no-async-promise-executor": "error", "no-case-declarations": "error", "no-class-assign": "error",
  "no-compare-neg-zero": "error", "no-cond-assign": "error", "no-const-assign": "error",
  "no-constant-binary-expression": "error", "no-constant-condition": "error", "no-control-regex": "error",
  "no-debugger": "error", "no-delete-var": "error", "no-dupe-args": "error", "no-dupe-class-members": "error",
  "no-dupe-else-if": "error", "no-dupe-keys": "error", "no-duplicate-case": "error", "no-empty": "error",
  "no-empty-character-class": "error", "no-empty-pattern": "error", "no-empty-static-block": "error",
  "no-ex-assign": "error", "no-extra-boolean-cast": "error", "no-fallthrough": "error", "no-func-assign": "error",
  "no-global-assign": "error", "no-import-assign": "error", "no-invalid-regexp": "error",
  "no-irregular-whitespace": "error", "no-loss-of-precision": "error", "no-misleading-character-class": "error",
  "no-new-native-nonconstructor": "error", "no-nonoctal-decimal-escape": "error", "no-obj-calls": "error",
  "no-octal": "error", "no-prototype-builtins": "error", "no-redeclare": "error", "no-regex-spaces": "error",
  "no-self-assign": "error", "no-setter-return": "error", "no-shadow-restricted-names": "error",
  "no-sparse-arrays": "error", "no-this-before-super": "error", "no-unassigned-vars": "error", "no-undef": "error",
  "no-unexpected-multiline": "error", "no-unreachable": "error", "no-unsafe-finally": "error",
  "no-unsafe-negation": "error", "no-unsafe-optional-chaining": "error", "no-unused-labels": "error",
  "no-unused-private-class-members": "error", "no-unused-vars": "error", "no-useless-assignment": "error",
  "no-useless-backreference": "error", "no-useless-catch": "error", "no-useless-escape": "error", "no-with": "error",
  "preserve-caught-error": "error", "require-yield": "error", "use-isnan": "error", "valid-typeof": "error",
};
// END RECOMMENDED

// no-undef, no-redeclare, no-const-assign and no-dupe-keys come with it.
const rules = {
  ...RECOMMENDED,
  "no-unused-vars": ["error", { args: "none", varsIgnorePattern: "^_", ignoreRestSiblings: true, caughtErrors: "none" }],
  "no-empty": ["error", { allowEmptyCatch: false }],
  "prefer-const": "error",
  // The terminal parsers match control bytes by design.
  "no-control-regex": "off",
  complexity: ["error", 25],
  "max-lines-per-function": ["error", { max: 150, skipBlankLines: true, skipComments: true }],
};

const FETCH_MESSAGE = "Call the server through core/api.js apiFetch (4.5a); a plugin client imports /js/core/api.js.";
const HTML_SINK_MESSAGE = "Render through core/html.js (html`…` + render(): values are text, a re-render keeps the focused node), "
  + "never .innerHTML/.outerHTML or insertAdjacentHTML (4.31c); clear with replaceChildren().";
const HTML_SINK = "/^(inner|outer)HTML$/";
export const HTML_SINK_BAN = [
  `AssignmentExpression > MemberExpression.left[computed=false][property.name=${HTML_SINK}]`,
  `AssignmentExpression > MemberExpression.left[computed=true][property.value=${HTML_SINK}]`,
  `AssignmentExpression > MemberExpression.left[computed=true][property.type='TemplateLiteral'][property.expressions.length=0][property.quasis.0.value.cooked=${HTML_SINK}]`,
  "MemberExpression[computed=false][property.name='insertAdjacentHTML']",
  "MemberExpression[computed=true][property.value='insertAdjacentHTML']",
].map((selector) => ({ selector, message: HTML_SINK_MESSAGE }));

export default [
  {
    files: [...FE_GLOBS],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...browserGlobals, ...vendorGlobals },
    },
    // no-import-assign guards the modularization: an ESM import binding is
    // read-only, so a moved module-level `let` whose writer was left behind
    // would be a runtime TypeError. Static-flag it (FE only — where the split
    // happens) instead of waiting for the path to run.
    rules: { ...rules, "no-import-assign": "error" },
  },
  {
    // The fetch ban (see the header).
    files: [...FE_GLOBS],
    ignores: ["public/js/core/api.js"],
    rules: {
      "no-restricted-globals": ["error", { name: "fetch", message: FETCH_MESSAGE }],
      "no-restricted-properties": ["error", ...["window", "globalThis", "self"]
        .map((object) => ({ object, property: "fetch", message: FETCH_MESSAGE }))],
    },
  },
  {
    // The HTML sink ban (see the header). The FE sets no other
    // no-restricted-syntax: a later FE one spreads ...HTML_SINK_BAN, since a
    // second setting for the same files replaces this one.
    files: [...FE_GLOBS],
    rules: { "no-restricted-syntax": ["error", ...HTML_SINK_BAN] },
  },
  {
    files: SERVER_GLOBS.filter((glob) => !WORKER_GLOBS.includes(glob)),
    ignores: [...EXEMPT],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals,
    },
    rules: { ...rules, "no-console": "error", "no-restricted-syntax": ["error", ...processEnvBan, ...fsNaming] },
  },
  {
    // The exempt process.env readers keep the fs naming.
    files: ["config/**/*.js", "restart-preflight.js"],
    rules: { "no-restricted-syntax": ["error", ...fsNaming] },
  },
  {
    files: WORKER_GLOBS,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: workerGlobals,
    },
    rules,
  },
  {
    files: [...CJS_GLOBS],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: { ...nodeGlobals, require: "readonly", module: "writable", exports: "writable", __dirname: "readonly", __filename: "readonly" },
    },
    rules,
  },
  {
    // The plugin timer block (see the header). Scope-aware: a local binding
    // named setTimeout (ctx.timers destructured) is not the global.
    files: ["plugins/*/server/**/*.js"],
    ignores: PLUGIN_TIMER_EXEMPT,
    rules: {
      "no-restricted-globals": ["error", ...TIMER_NAMES.map((name) => ({ name, message: timerMessage(`a bare ${name}`) }))],
      "no-restricted-properties": ["error", ...["globalThis", "global"].flatMap((object) => TIMER_NAMES
        .map((property) => ({ object, property, message: timerMessage(`${object}.${property}`) })))],
      "no-restricted-imports": ["error", { paths: TIMER_MODULES.map((name) => ({ name, message: timerMessage(name) })) }],
      // A rule set here replaces the server block's, so the list keeps its
      // process.env ban (2.12) and fs naming (4.2) ahead of the timer selector.
      "no-restricted-syntax": ["error", ...processEnvBan, ...fsNaming, {
        selector: `ImportExpression[source.value=/^(node:)?timers(\\/promises)?$/]`,
        message: timerMessage("a dynamic import of node:timers"),
      }],
    },
  },
  {
    files: [...SCRIPT_GLOBS],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...nodeGlobals, ...browserGlobals },
    },
    rules,
  },
];
