# Workspaces — first-class, server-authoritative (design)

> **Status:** built · **Last verified:** 2026-11-02 ·
> **Owner section:** `docs/agents/workspaces.md` ·
> **Deltas:** newest first.
> - **2026-11-02** — vestigial names (phase 4 increment 4.36): the sidebar's
>   render is `renderWorkspaceTree` (was `renderReportList`) and its element
>   `workspaceTreeEl` (was `reportListEl`; the DOM id `#tree` is unchanged),
>   and the sidebar is a navigation landmark holding one list per date group
>   (the open workspace's row says `aria-current`) instead of a half-built
>   `role="tree"`. No behavior change.
> - **2026-10-29** — fictional identifiers (phase 1 increment 1.9): the example
>   paths use `/Users/you/src` (`~/src`) for the owner's project dir; no
>   behavior change.
> - **2026-10-29** — default project dir (phase 1 increment 1.6): the old fixed
>   project root is gone, so the default allowed roots (§9) are `$HOME` +
>   `SCRIPTORIUM_DEFAULT_PROJECT_DIR` (only when set and present) + the
>   workspaces root, and a workspace terminal's base dir defaults to that dir,
>   else `$HOME`.
> - **2026-10-28** — default roots (phase 0 increment 0.12): `dir` and home
>   folders default to `<state dir>/workspaces` when the state dir is outside
>   the checkout, else `~/scriptorium-workspaces` (never `~/src/workspaces`,
>   which the owner now pins via `REPORT_VIEWER_WORKSPACES_DIR`); the default
>   allowed roots (§9) are `$HOME` + the fixed project root + the workspaces
>   root; the report watcher runs only with `REPORTS_DIR` set.
> - **2026-09** — the `REPORT_VIEWER_WORKSPACES` kill switch was removed; the
>   store, transport, and FE projection are unconditional.
> - **2026-06-24** — the Markdown report viewer was removed: the `report` item
>   type is gone (workspaces hold `file`/`terminal`/`iframe` only; persisted
>   `report` items drop on load), the FE is server-workspaces-only, and there is
>   no reader window. Report / reader / `report`-item mentions below are historical.
> - **2026-06-22** — v1 built and cutover done (one workspace per report group).
>
> Architecture + invariants live in `docs/agents/workspaces.md`; this file is the rationale of
> record (mirrors `NOTIFICATIONS-DESIGN.md`). See §10 for divergences from the design.

The goal: stop treating **reports** as the primary organizing unit and make the
**workspace** first-class — a server-persisted, open-ended container with its
own working directory that any file, report, terminal, or iframe (and later a
file explorer) can be associated with. Reports become *one content type among
many*, not the spine.

This is a **re-rooting, not a rewrite.** We invert the hierarchy and move the
source of truth to the server, reusing the store/transport blueprint already
proven by the notification core. Existing terminal/report rendering largely
survives behind a new composition layer.

---

## 0. Decisions locked (design + grill)

1. **One workspace type, scratch-like.** No report-derived workspaces, no
   "kinds," no `linkedReportGroup`. A workspace is a user-created entity with a
   name, an icon/color, **its own working directory**, and an ordered list of
   items. Reports demote *fully* to associable content — they never spawn or
   define a workspace.
2. **A workspace owns *composition*, not content bytes.** It is an ordered set
   of **typed references** (items). Referenced content lives in its native store
   (filesystem / terminal registry / the web).
3. **Item types (v1):** `file` (view-only render — markdown like a report, other
   files shown as-is; **no in-app editing**), `report` (the existing
   report-rendering path), `terminal` (a reference to a registry id), `iframe`
   (a URL). `file-explorer` (a root path) is the **v2** open-endedness proof.
   There is **no `note` type and no editor** — you edit files in your terminal
   (vim); the `file` viewer just renders and **live-reloads** them.
4. **Every workspace has one working directory (`dir`).** Creating a workspace
   **mkdir's a fresh directory**; all terminals opened in the workspace spawn
   there (wire `workspace.dir` → the terminal-spawn cwd, generalizing
   `terminalCwdForReport`). The dir is your home base for vim/agent output, which
   you then associate as `file` items.
5. **References are many-to-many; detach ≠ delete.** Removing an item detaches
   the reference only. Removing a `file` item never deletes the file; removing a
   `terminal` item never kills the pty; a terminal referenced by **zero**
   workspaces keeps running; a terminal may appear in **more than one** workspace
   (rendered as additional viewers — see #6). **Deleting a workspace removes the
   composition but never the `dir`**, unless you explicitly opt into a separate,
   confirmed "also delete directory" (move-to-Trash, never `rm -rf`).
6. **Shared terminals letterbox — geometry model unchanged.** A pty is one real
   size; the existing server-authoritative controller/follower model handles N
   viewers already. A terminal in two workspaces renders at the controller's
   size; the other workspace letterboxes. Independent per-workspace sizing of one
   pty is impossible — that's two terminals, not one.
7. **Server = pure composition.** The server store holds *what's in the
   workspace* — set, names, icons/colors, `dir`, items + canonical order. It
   holds **nothing about placement.** Every spatial concern — slot/role, pixel
   sizes, splits, focus, scroll, and *which workspace a given tab is viewing* —
   is **device-local**.
8. **Server-authoritative store**, modeled on `notification-store.js`: canonical
   entity per workspace keyed by opaque id, single global monotonic `seq`, atomic
   temp+rename `workspaces.json` (debounced like `terminals.json`), snapshot +
   seq-ordered deltas over a WS, idempotent HTTP commands. The FE is a
   **projection** with optimistic commands that roll back on an unacked POST.
9. **File access is rooted at `$HOME`.** `file`/`report` refs resolve through a
   generalized `safeResolve` against an **allowed-roots set** (default `$HOME` +
   `REPORTS_ROOT` + the default project dir, configurable via
   `REPORT_VIEWER_FILE_ROOTS`).
   Anything outside is 403. **The server binds to `127.0.0.1`** (loopback only) —
   a standalone hardening that is a prerequisite for shipping arbitrary file
   reads on an otherwise-unauthenticated server.
10. **iframe = any URL + an escape hatch.** No allowlist; every `iframe` pane has
    a persistent **"open in browser"** control (server-side `open`, like the
    existing Gmail/Linear deep-links) plus a best-effort "looks blank — may block
    embedding" hint. In practice most targets are localhost, so framing usually
    works.
11. **No migration machinery — Claude recreates by hand.** The store starts
    empty. After it + its commands exist, Claude does a **one-time manual
    recreation**: reads `terminals.json` directly (live terminals, cwds,
    grouping — safe) and parses a pasted localStorage blob (scratch names /
    groupings), then POSTs `create` + `add-item`. **The live `:3777` app is never
    opened** (opening it can claim controller geometry and reshape live ptys).
12. **Kill switch:** `REPORT_VIEWER_WORKSPACES=0` reverts to the localStorage-only
    path during the strangler. (historical; the flag was removed 2026-09.)
    **Search stays global/unchanged** and **archive is dropped** for v1 (active +
    delete only).

---

## 1. Why re-root

**Current model (the report is the identity).** `public/app.js` holds one
localStorage blob (`report-viewer-state-v1`). A workspace is keyed by
`terminalGroupKeyForPath(reportPath)` for report groups, or a synthetic
`scratch:<ts>` for user-created ones. Nearly all per-workspace state is keyed off
`state.activeWorkspaceKey`. The server has **no workspace entity** — it only tags
terminals with a `reportPath`/`ownerKey` and filters by it.

**The pain:** reports are the only first-class content (no files/iframes/
explorers); two workspace kinds with divergent lifecycles; and localStorage is
fragile truth (two tabs clobber the single blob, nothing survives to another
device, no server backup of how you've arranged things).

**The goal:** workspace-first, directory-backed, open-ended, server-persisted —
solid enough that adding a file explorer later is a new item *type*, not a new
subsystem.

---

## 2. Target architecture

```
                    ┌──────────────────────────────────────┐
   content lives    │            workspace-store.js          │   persistence
   in native        │  (transport/render-agnostic "brain")   │  workspaces.json
   stores:          │  • canonical Workspace entities        │  (atomic temp+rename,
                    │  • opaque ids, global monotonic seq    │   debounced)
   filesystem ◄─────┤  • COMPOSITION ONLY: name, icon, dir,  │
   (files/reports;  │    ordered typed-reference items       │
    workspace dirs) │  • commands: create/rename/icon/       │
                    │    add-item/remove-item/reorder/delete │
   terminal         │  • reference health (fail-open)        │
   registry ◄───────┤  • NO placement / NO layout            │
   (terminals.json) └───────────────┬────────────────────────┘
                                     │ snapshot + seq deltas
   the web ◄──────                   │ (WS: /api/workspaces/socket)
   (iframe URLs)                     │ HTTP idempotent commands
                                     ▼
                    ┌──────────────────────────────────────┐
                    │        public/app.js (a projection)    │
                    │  • state hydrated from snapshot         │
                    │  • optimistic commands, roll back on    │
                    │    unacked POST                         │
                    │  • generic PANE HOST dispatches on      │
                    │    item.type (report / file / terminal  │
                    │    / iframe / explorer)                 │
                    │  • workspace switcher / management UI   │
                    │  • ALL placement + active-ws pointer    │
                    │    stay device-local                    │
                    └──────────────────────────────────────┘
```

The store is the only writer of `workspaces.json`; every tab is a read-projection
that converges via deltas — the shape that fixed the notification core's
multi-tab problem.

---

## 3. The canonical workspace entity + item model

```jsonc
// Workspace — composition only. No placement, no kinds.
{
  "id": "ws_a1b2c3",          // opaque, stable, server-minted; NEVER a path
  "name": "auth refactor",
  "icon": "🔐",               // optional
  "color": "#7c5cff",         // optional
  "dir": "/Users/you/src/workspaces/auth-refactor",  // working dir; mkdir'd at create
  "createdSeq": 41,
  "updatedSeq": 188,
  "items": [ /* Item[] — ordered; order is significant */ ]
}

// Item — discriminated union on `type`. `ref` is a pointer, never content.
// No `view`/`slot` — placement is device-local.
{
  "id": "it_9z8y",            // opaque, stable, decoupled from the ref
  "type": "file" | "report" | "terminal" | "iframe" | "file-explorer",
  "ref": { /* type-specific */ },
  "title": "optional display override",
  "addedSeq": 120
}
```

`ref` by type:
- `file`: `{ "path": "/abs/path" }` — **view-only**; markdown renders like a
  report, other files display as-is; **live-reloads** on disk change.
- `report`: `{ "path": "/abs/path" }` — the existing report-rendering path
  (handoff metadata etc.).
- `terminal`: `{ "terminalId": "term_…" }` — points at the existing registry.
- `iframe`: `{ "url": "https://…" }`.
- `file-explorer` (v2): `{ "rootPath": "/abs/dir" }`.

**Identity rules (load-bearing):** `id` (workspace and item) is opaque, stable,
server-minted, and **never derived from a path or report key**. Renaming/moving a
file or re-pointing a ref leaves the item id unchanged, so nothing orphans. The
collapse to a single type means there is no identity tied to a report group at
all.

**`dir` rules:** set at creation by `mkdir` of a fresh directory under a
configurable root (`REPORT_VIEWER_WORKSPACES_DIR`, default `~/src/workspaces/
<slug>`); must resolve within the allowed roots (§9); drives terminal-spawn cwd;
never auto-deleted (§0.5).

---

## 4. The store (`workspace-store.js`)

Mirrors `notification-store.js`:
- **Canonical map** `id → Workspace`, in-memory, single source of truth.
- **Apply-by-id**, idempotent — a retried command is a no-op.
- **One global monotonic `seq`**; each mutation stamps `updatedSeq`, emits a
  delta; cursors let a reconnecting tab catch up.
- **Persistence:** atomic temp+rename of `workspaces.json`, debounced (the
  `terminals.json` pattern). The store is the **sole writer**; the FE never
  writes the file.
- **Commands (DI for testability):** `create` (mkdir's `dir`), `rename`,
  `setIcon`, `setColor`, `addItem`, `removeItem`, `reorderItems`, `delete`
  (composition only — keeps `dir`), `deleteWithDir` (separate, confirmed,
  move-to-Trash).
- **Reference-health sweep:** marks items whose ref vanished as `missing`/`dead`
  — **discover-only, fail-open** (mirrors notification `reconcile()`); never
  deletes an item.

No migration/seed code (see §0.11 / §10).

---

## 5. Item resolution & reference health

Each item type has a tiny adapter that resolves its ref to renderable content and
reports liveness:

| type | resolve | liveness |
|------|---------|----------|
| `file` | read via the file API; render md / show raw; **live-reload via report watcher** | path exists? |
| `report` | existing report renderer | path exists? |
| `terminal` | existing terminal WS by id | registry entry alive / exited? |
| `iframe` | `src=url`; "open in browser" always present | n/a (web owns it) |
| `file-explorer` (v2) | list `rootPath` | dir exists? |

**Fail-open is mandatory.** A missing file or dead terminal renders a *missing* /
*exited* placeholder — the item is **never silently dropped**. Only an explicit
user remove detaches it. (Same discipline as the notification sweep.)

---

## 6. Transport (`server.js`)

Mirrors the notification transport:
- **WS** `/api/workspaces/socket`: `hello{cursor}` → full `snapshot` (no side
  effects / no alerts) → `seq`-ordered `delta`s. ws-ping + app heartbeat.
- **HTTP idempotent commands:** `POST /api/workspaces/{create,update,add-item,
  remove-item,reorder,delete}`. Each returns the new `seq` so the optimistic FE
  can confirm/roll back.
- **Test seam** `REPORT_VIEWER_WORKSPACES_TEST=1` exposing
  `_test/{emit,sweep,stats}` + an in-memory store — never registered in
  production. `scripts/probe-workspaces-all.sh` lands with the build (reconnect,
  restart-survival, multi-tab convergence, dedupe, detach≠delete, reference-health
  fail-open).

---

## 7. Source-of-truth boundaries

| What | Authority | Notes |
|------|-----------|-------|
| Workspace set, names, icons/colors | **server store** | `workspaces.json` |
| Workspace `dir` | **server store** | mkdir'd at create; drives terminal cwd |
| Items: which, type, ref, order | **server store** | composition is portable |
| File / report **content** | **filesystem** | referenced by path; live-reloads; never copied into the store |
| Terminal pty + scrollback | **terminal registry** | `terminals.json` + ptyhost daemons, unchanged |
| iframe content | **the web** | URL only |
| **All placement** — slot/role, pixel sizes, splits, focus, scroll | **device-local** localStorage | nothing spatial on the server |
| **Which workspace this tab is viewing** | **device-local** | two tabs/devices view different workspaces independently |

Rule of thumb: *server = what's in the workspace; device = how it's drawn here.*

---

## 8. Frontend (`public/app.js`) — projection + pane host

- **`state` becomes a projection.** Composition fields (`workspaces`,
  `workspaceOrder`, `scratchWorkspaces`, item membership) derive from the
  snapshot; the spatial maps (`scrollPositions`, `terminalLayouts` sizes,
  `activeWindowByGroup`, the viewed-workspace pointer) stay **local, re-keyed by
  the opaque workspace id**. The ~360 `state.activeWorkspaceKey` reads largely
  survive — what changes is hydration + a delta-applier, not every consumer.
- **Pane host (the new surface).** A generic renderer dispatching on `item.type`.
  The existing reader pane and terminal windows become *pane implementations*
  behind it; `file` (read-only render) and `iframe` are new ones. This is what
  makes the model open-ended — `file-explorer` is just another case. **No
  editor** is built.
- **Workspace management UI:** a real switcher with rename / reorder / duplicate /
  icon+color / keyboard switching, and "new workspace" (which mkdir's the dir).
- **Optimistic + rollback:** commands apply locally, POST, and roll back the
  local change if the POST doesn't ack (the notification-FE pattern).

---

## 9. Hard invariants to preserve

- **Detach ≠ delete.** Removing a `file` item never deletes the file; removing a
  `terminal` item never kills the pty; **deleting a workspace keeps its `dir`**
  unless you explicitly opt into the separate confirmed dir-delete. A
  zero-reference terminal keeps running.
- **No in-app editing.** `file` items are view-only and live-reload; editing is
  the terminal's job. (No `note` type, no editor.)
- **References fail open.** A missing path / dead terminal renders a placeholder;
  items are removed only by explicit user action; the health sweep is
  discover-only.
- **Opaque, stable ids**, never derived from paths/report keys — re-pointing a ref
  cannot orphan anything.
- **Server holds no placement** and the **active-workspace pointer is
  device-local** — two tabs/devices must not fight over geometry or which
  workspace is shown.
- **Single writer.** Only the store writes `workspaces.json`; the FE mutates only
  through commands.
- **Loopback bind + allowed-roots wall.** The server binds `127.0.0.1`; file refs
  resolve only within the allowed roots — together these gate arbitrary file
  reads on an unauthenticated local server.
- **Boot is silent.** Snapshots carry no side effects.
- **Shared-terminal geometry unchanged** — controller sets size, other workspaces
  letterbox.

---

## 10. Cutover (no migration machinery) — BUILT

Operational runbook and recreation script (`CUTOVER.md` /
`scripts/recreate-workspaces.mjs`) were removed 2026-09 — the cutover was a
one-time historical action; git history is the record.

1. **Build** `workspace-store.js` + transport + commands + probes + the FE
   re-rooting (projection-driven switcher, report-item documents, terminal items,
   CRUD, Linear-paste). Prerequisite hardening landed first: bind `127.0.0.1` +
   allowed-roots `assertPathAllowed`. **Done.**
2. **Recreated the world once** via a `recreate-workspaces.mjs` script (removed 2026-09; the scripted
   form of "Claude recreates by hand"): READ-ONLY against the running,
   workspace-enabled server (`GET /api/{config,reports,terminals}`) → one
   workspace per report group (reports as `report` items, group terminals as
   `terminal` items, a terminal's cwd adopted as `dir`), plus a workspace per
   leftover/scratch terminal. POSTs through the command API only; **never opens
   the live app**. `--dry-run` previews; refuses a non-empty store unless
   `--force`.
3. **Flip the FE flag.** `REPORT_VIEWER_WORKSPACES` gates ONLY the FE rendering;
   the store + endpoints are unconditional. (historical; the flag was removed
   2026-09 — FE projection is unconditional too.) So cutover = deploy with the flag
   **off** (FE legacy, zero disruption) → run recreation (populates the store,
   invisible to the FE) → flip the flag **on** (FE renders the populated store).
   Set it back to `0` to roll back to the untouched legacy path. Empty
   report-group "workspaces" simply aren't recreated — the tab strip stops
   auto-populating per report group, which is the point.

> Divergences from the original design, by build: the entity gained wall-clock
> `createdAt`/`updatedAt` (composition metadata; the switcher groups/sorts by
> them). The FE is an **adapter**, not a parallel path — server entities are
> mapped into the legacy workspace shape so `renderTabs`/`renderWorkspaceTree`/
> `openWorkspace`/the reader are reused (a data-source swap). The flag gates only
> the FE (the store is always up), enabling a clean off→populate→on cutover with
> no empty window.

Phasing of the FE work (each shippable): (1) store + switcher reads from snapshot;
(2) item model + pane host, with `file` + `iframe` as the first net-new types;
(3) management UX (reorder/duplicate/icon/color/keyboard); (4) `file-explorer`
type + report tree demotes to an add-item picker.

---

## 11. Open questions / deferred

- **iframe blank-detection polish** — best-effort timeout hint only; no reliable
  cross-origin signal exists.
- **Workspace `dir` default location** — `~/src/workspaces/<slug>` is the
  proposed default root; confirm at build time.
- **External-change conflicts** on a live-reloading `file` — v1 is last-writer +
  mtime "changed on disk" hint; no real conflict resolution.
- **Richer file viewing** (syntax highlight, large-file handling) — deferred;
  v1 renders markdown + plain text/image.
- **Search across a workspace's items** — global report search unchanged in v1.
- **Archive state** — dropped in v1; revisit if the tab strip crowds.
- **`file-explorer` scope** (browse-only vs. ops) — v2.
