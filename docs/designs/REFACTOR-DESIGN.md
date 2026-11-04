# public/app.js → ES modules (refactor — rationale of record)

> **Status:** historical · **Last verified:** 2026-10-31 ·
> **Owner section:** `public/js/CLAUDE.md` ·
> **Deltas:** newest first. Behavior-preserving refactor, done & probe-green — the
> 9,589-line `public/app.js` monolith became a thin entry + ES modules; only
> internal structure changed. Architecture + invariants graduate to `public/js/CLAUDE.md`;
> this file is the *why*.
> - **2026-10-31** — 4.30 split the `state` object into four `core/store.js`
>   slices (`layoutSlice`, `workspaceSlice`, `terminalsSlice`, `overlaysSlice`):
>   a write is `set()`, which re-renders subscribers (the workspace tree), and
>   probe-fe-layering (s) budgets the writes from outside each field's owner.
>   The sections below that say `state` mean those slices.
> - **2026-10-31** — 4.28a added the `core/bus.js` this file declined, for the
>   up-edges outside the four: `notifications/transport.js` → `workspace.js`
>   (`workspace:open-at-terminal`, which still resolves the visit's outcome, so
>   nothing became fire-and-forget) and `filewindow.js` → `window.js`
>   (`window:*`); `reportFeErrorOnce` moved to `core/errors.js`. The cycle is
>   back to the four below, pinned by `probe-fe-layering` (o)'s budget.
> - **2026-10-29** — wording only: the `layout ⇄ …` cycle note names the
>   2026-09 window-manager move to `layout.js` instead of a private plan doc
>   (the program is summarized in `docs/agents/refactor-history.md`).
> - **2026-08-07** — `search.js` is no longer just the leader dispatcher; it hosts
>   `handleCommandKey` and the bare-key command table. The module inventory below
>   is historical — the current module inventory is in `public/js/CLAUDE.md`.
> - **2026-06-24** — the report viewer was removed afterwards: `model/reports.js`
>   is gone; `window`/`workspace` no longer carry reader/report code.
>   Reader/report mentions below are historical.

The 9,589-line `public/app.js` monolith became a **thin entry (≈315 lines) +
23 ES modules**. The goal was not just to split the file but to install the
seams the workspaces re-rooting builds on: pure models as the base, a clean
composition-vs-placement split of `state`, and feature modules that own their
own DOM + wiring.

## How it was done safely (the net)

No FE tests existed, so a **4-layer verification net was built first** and run
after every step (`npm run net` / `scripts/refactor-net.sh` — both retired
2026-07-24 once the refactor shipped; today's FE gate is `npm run gate:fe` =
eslint + smoke, and layer 1 below survives as a refactor-only tool):

1. **`scripts/verify-appjs-faithful.mjs`** — acorn AST diff vs the baseline
   (`wt/workspaces:public/app.js`). Proves every one of the 466 top-level
   functions still exists with a **byte-faithful body** (reindentation tolerated,
   any token change flagged). This is what makes "behavior-preserving" a proof:
   nearly every extraction was a pure code-move, and this caught any accidental
   edit or forgotten-delete (duplicate).
2. **`eslint.config.js`** (`no-undef`) — catches the #1 ESM hazard (a referenced
   symbol that wasn't imported) statically across **all** code paths, not just
   the ones a smoke test runs. Stays on as a permanent gate.
3. **`scripts/probe-fe-smoke.mjs`** — headless-Chrome smoke against a fully
   isolated server (own port, throwaway dirs, blanked Slack/Linear tokens). 10
   checks: load with zero console errors, workspaces channel, reader render,
   tab strip, terminal+xterm+resize, search overlay, notif widgets, requests
   console, `window.__workspaces` round-trip.
4. **Backend probes** (`probe-all.sh` / `probe-notif-all.sh` /
   `probe-workspaces.mjs`) — never touched `server.js`; these confirm it.

The net's layers are complementary: layer 2 caught a missing import on a path
layer 3 never exercised (a requests-Escape handler); layer 3 caught a stale
cross-module import (`'../app.js' does not provide hideActiveWorkspace`) that
layer 2 can't see (eslint does no module resolution).

**`scripts/extract-module.mjs`** is the codemod that did the moves: it relocates
named top-level declarations (and parse-time `addEventListener` wiring, by AST
node) byte-faithfully, carries leading doc-comments, wires imports, and guards
against overlapping/duplicate moves. Each move authors its own manifest JSON,
passed as the codemod's argument (the historical applied manifests were removed
2026-09; git history has them).
**`scripts/trim-imports.mjs`** removes imports that go unused as a symbol's
callers move out. **`scripts/symbols.mjs`** lists top-level decls for planning.
**`scripts/deexport-internal.mjs`** tightens the export surface (below).

## Export-surface tightening

The codemod gave every moved top-level declaration an `export`, so the modules
initially exposed **644 symbols when only ~202 actually crossed a module
boundary**. `scripts/deexport-internal.mjs` rebuilds the real import graph and
strips `export` from any declaration whose every bound name is imported by no
other file (conservative: skips specifier-form and mixed declarations,
re-parses each file). Result: **207 exports** = each module's genuine public
contract (202 consumed + 5 forward-API, below). Body-neutral, so the faithful
proof is unaffected; a wrong de-export would surface at module-load in the smoke
("does not provide export X"). The tool is idempotent and safe to re-run after
adding modules — over-exports show up immediately.

A real payoff: with internals no longer blanket-exported, **eslint
`no-unused-vars` becomes a dead-code detector**. The pass surfaced 11 unreferenced
symbols, all defined-but-never-called in the original monolith too (verified
against the baseline — the refactor dropped zero call sites):
- **5 forward-API** (`channel.js` `wsUpdate`/`wsRemoveItem`/`wsReorderItems`/
  `wsReorderWorkspaces`/`wsDuplicate`) — the workspace-mutation commands the
  pane-host (WORKSPACES tasks 6/7) will call. Kept exported (they're the public
  contract, just unconsumed) and listed in the tool's `KEEP` set so it won't
  strip them before their consumer lands.
- **6 genuinely-dead helpers** (`window.js` `reportGroupIndexForReport`,
  `reportIndexForGroup`, `copyActiveTerminalSelection`, `closeCurrentReport`;
  `workspace.js` `groupReportsByDate`; `terminals.js`
  `applyAllTerminalMouseModes`) — left de-exported, so eslint flags them
  (advisory warnings, 0 errors). Pre-existing dead code, not introduced here;
  deletion is the author's call, kept out of the behavior-preserving move.

The classic→`type="module"` flip was confirmed safe for this: the app uses
`addEventListener` exclusively (no inline `on*=` handlers) and exposes no
top-level function on `window` (only `window.__workspaces`), so losing the
implicit globals broke nothing.

## Module tree (dependency flows downward)

```
public/app.js                 entry/composition-root: imports, marked config,
                              DOM event wiring (the shell), boot(), window.__workspaces
public/js/
  core/   constants · state · dom · util · persistence   (leaf — imported by all)
  model/  reports · workspaces                            (pure queries; import core)
  uiscale         (per-display zoom; leaf beside core — imports only core/, EMITS a
                   `ui-scale:changed` event that terminals/requests subscribe to)
  notifications/  toasts · transport · dnd
  widgets/        usage · linear · slack · gmail · gcal
  toolframe · requests · channel
  terminals       (WS+xterm view, geometry, activity, mouse)
  layout          (master+stack window manager: renderWindows, per-workspace
                   layout/order model, drag-resize, makeRenamableTitle)
  window          (active-window/focus state machine, vim, pop-out, reader scroll)
  search          (leader + search overlay + lightbox + highlight)
  workspace       (report list + tabs + reader + navigation: openReport/openWorkspace/
                   refreshReports/scratch) — bundles tabs+reader+navigation
  keyboard        (key dispatch; top of the graph — imported ONLY by app.js, nothing
                   below; terminals gets its normal-mode handler by injection)
shared/           isomorphic models imported by BOTH server.js and public/js —
  linear-plan-model · linear-inbox-model · wake-when   (import-free by rule; a
  probe loads them standalone in Node, the browser serves them at /shared/; a
  public/js module reaches them via ../../shared/x.js — repo-root shared/ in Node,
  /shared/x.js root-clamped in the browser. server.js imports shared/, never public/)
```

- **`core/state.js`** holds the `state` object (the four slices since 4.30) +
  the shared singleton Maps (`terminalViews`, `toolFrames`); exported once so every importer shares the
  live reference. The one cross-module reassigned scalar, `uiScaleValue`, is a
  **live binding** export from `uiscale.js`.
- **Models are pure leaves** — `model/reports.js` and `model/workspaces.js` are
  the ~40 cross-calls that were really just reads; isolating them collapsed most
  of the apparent cycle.
- **`app.js` is the composition root**: it imports each subsystem and wires the
  shell's DOM listeners + `boot()`. No module imports from `app.js`.

## The reports↔terminals↔window↔keyboard cycle

The original brief proposed a `bus.js` to break this. In practice **ESM handles
the cycle**: the cross-module references are all *functions called at runtime*
(event handlers, never module-eval time), so direct cyclic imports
(`window ⇄ terminals`, `workspace ⇄ terminals`, `terminals → workspace.openWorkspace`,
and — since the 2026-09 window-manager move to `layout.js` — `layout ⇄ terminals`, `layout ⇄ window`, `layout ⇄ workspace`)
are correct and smoke-confirmed. The decision was therefore **direct imports,
no bus** — less indirection, lower risk, and the cycle was never a correctness
gate (it's why `openWorkspace` could keep `await`ing `loadTerminals`, which a
fire-and-forget bus event would have changed).

## Deliberate decisions / follow-ups

- **No `bus.js` (deviation from the brief, by design).** Direct ESM-cyclic
  imports gave the module separation without indirection. The two genuine
  "up-edges" — `terminals`-activity and `notifications/transport` calling
  `openWorkspace`/`openReport` on a click — are direct imports today. If the
  workspaces **pane-host** wants an event seam (it likely will, to react to
  `workspace:opened`/`item:added` generically), a tiny `core/bus.js` is a clean,
  well-scoped add **at that point** — convert exactly those call sites to
  `emit`, have `workspace.js` subscribe. Best done with the consumer that needs it.
- **`workspace.js` bundles tabs + reader + navigation** (~1140 lines). They form
  a tight cycle; co-locating them avoided fragile intra-trio import wiring. It's
  a clean pure-move split later (the brief's `reader.js` / `tabs.js` /
  `navigation.js`) if it grows — the seams are already function boundaries.
- **The classic→`type="module"` flip** kept the "scale never flashes in"
  contract via a tiny pre-paint inline scale-applier in `index.html` `<head>`
  (mirrors `uiscale.applyUiScale`; keep in sync).
- **The DOM event-wiring (the "soup") lives in `app.js`** as the composition
  root, calling into the owning modules. Distributing each listener into its
  module is possible but offers little over a single explicit wiring block.

## `state` split for the workspaces re-rooting

The census (in the refactor analysis) classified every `state` field as
server-authoritative **composition** vs device-local **placement**, and flagged
the 13 fields keyed by the old string workspace-key that the re-rooting must
re-key to the server's opaque id. That split now lines up with module
boundaries (`model/workspaces.js` owns the composition queries; placement stays
in `state` + `core/persistence.js`), so the re-rooting is a data-source swap,
not another teardown.

## Handback

`wt/refactor` fast-forwards into `wt/workspaces` (it never diverged off the
backend). Run `npm run gate:fe` (eslint + smoke) after FE changes; it's the
standing gate — the faithful-move layer was retired with this refactor (it
fails by design once a function body is edited for a feature). The pane-host / management-UI work resumes on this modular
base — `workspace.js` (tabs + reader + navigation) and `terminals.js` are the
pane implementations the generic host will dispatch to.
