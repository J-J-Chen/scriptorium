# HTTP auth — the trust wall and the API token — agent guide

This doc covers who may call the server: the trust wall (`http-trust.js`: Host,
Origin, Sec-Fetch-Site; moved verbatim from foundation.md in 2.13) and, behind
it, the API token: `api-token.js` (the ring, its files, the cookie, the
per-request classes, enforcement and the `[api-auth]` log), `config.js`'s
`commitBoot` hook that mints it, `npm run open` (`scripts/open.mjs`), the
callers that send it and `scripts/api-auth-report.mjs`. The
file sandbox and the app CSP stay in
[foundation](foundation.md#the-file-sandbox-and-the-app-csp). Hard rules, the
worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## The trust wall (`http-trust.js`)

The `127.0.0.1` bind keeps other machines out but not other web pages: a page
could open a terminal's WebSocket (no same-origin rule on handshakes) and type
into the shell, reach every route by DNS rebinding, POST `text/plain` with no
preflight, or trigger a read route's side effects with an `<img>`.
`createTrustWall({port, env})` (pure, import-free) answers verdicts that
`server.js` applies FIRST: before the shutdown fence, and as the upgrade
router's first stage ([below](#the-upgrade-router)):
- **Host**, every request and upgrade: `127.0.0.1`/`localhost`/`[::1]` on
  `PORT`, plus `REPORT_VIEWER_ALLOWED_HOSTS` (comma list of `host:port`) and
  `REPORT_VIEWER_BASE_URL`'s host; else 421. The upgrade router checks it
  before parsing anything and parses paths against a fixed base (a malformed
  Host used to throw uncaught there).
- **Sec-Fetch-Site** `cross-site`/`same-site` on any `/api` method (matched
  case-insensitively, as Express routes) or upgrade: 403. One exemption: `GET
  /api/gmail/oauth/callback` as a navigation (Google's redirect); that route
  ends a pending sign-in only when its `state` matches.
- **Origin** present and not ours (`null` included) on a non-GET/HEAD/OPTIONS
  `/api` request or any upgrade: 403.
- `POST /api/csp-report` (the browser's own CSP reports, log-only) skips the
  Sec-Fetch-Site and Origin rules; Host still applies.
- No Origin and no `Sec-Fetch-*` passes: curl hooks, Node's fetch, the `ws`
  client, probes, terminal-notifier's curl. Browsers send Sec-Fetch-Site to
  every potentially trustworthy URL (loopback, `*.localhost`, https); a typed
  URL or bookmark sends `none`. A plain-http extra host under any other name
  gets none, so it keeps only the Host and Origin checks: boot logs a `[trust]`
  warning for it. Prefer `<name>.localhost:<port>`.

A rejection is JSON `{ok: false, error, code:"cross_origin_request"}`, `no-store`,
never reflecting Host or Origin (an upgrade's 421|403 carries the same body; a
check that threw is a bare `HTTP/1.1 400`); the
first of each kind per boot logs `[trust] rejected host|origin|fetch-site` and
later ones are only counted. `isOwnUrl` (the notification deep-link target)
compares origins, never prefixes. The Slack upload route keeps its stricter
same-origin rule on top, with the wall's host set. Any other host name the app
is opened under needs `REPORT_VIEWER_ALLOWED_HOSTS`. The `[trust]` lines go to
stdout (`launchd.out.log`), after the boot's `[boot]` marks.

## The upgrade router

`src/server/http/upgrade-router.js` (4.6, import-free) holds the server's one
`upgrade` listener: `createUpgradeRouter({trust, token, isShuttingDown,
routes, pluginUpgrade, terminals, reject}).listen(server)` in `server.js`.
Each upgrade runs, in order: the wall (`checkUpgrade`), then the token
(`checkUpgrade`: report mode classifies, enforce refuses), both in one
try/catch (a refusal is its status line with its `/api` JSON body, no-store; a
throw a bare 400); the shutdown
check (destroy: it would miss the 1012 sweep); the path against a fixed base
(a throw destroys); the core sockets (notifications, workspaces, tasks, and
5.18's events socket);
`pluginHost.upgrade` (a plugin's own socket, the Requests stream since 3.17,
or its 503); a live terminal's `/api/terminals/<id>/socket`; else
destroy. A new socket is a `routes` entry or a plugin's
`ctx.upgrades.register`, never a second listener: `probe-server-layering` S13
fails any other `.on("upgrade")` (or `once`, `addListener`, `prepend*`) and
any `ws` server not `{noServer: true}`; `probe-plugin-host` checks that a
plugin's ctx offers no way to listen.

## The HTTP kit

`src/server/http/route.js` (4.5a) holds the one error envelope:
`{ok: false, code, error: "<message>"}` plus an optional `retryAfterMs` (also
sent as Retry-After), `details` and a route's own extras. `error` stays a
string, because unreloaded tabs read it as one. A route's existing codes stay
byte-identical, and a code new in Phase 4 is snake_case.
- `HttpError(status, code, message, {details, retryAfterMs, extras})` is a
  route's deliberate refusal. `toEnvelope` maps any throw.
  - A body-parser error gets fixed text, because its message quotes the body.
  - A duck-typed `{status, code}` error keeps its code and message, but no
    other field.
  - A 500 is "Unexpected server error.".
  - `sendError` is the global error handler's default path. It runs after the
    plugins' body-error mappers, and it cuts a response that already started.
- `route(handler)`: an async route. It is no-store, its abort signal fires
  when the client goes, nothing is written after that, and the handler
  returns either a body or `{status, body}`.
- `syncRoute(handler)` answers in the tick it runs (`/signal`, 4.19).
- `jsonOnly()`: a 415 `{ok: false, error, code: "json-required"}`, the code
  core's settings, storage, Continue, Disconnect, clean-leaked-daemons,
  describe and fork gates, the host's postJson, requests' DELETE, Linear's
  reaction and Slack's open answer (the plan said `unsupported_media_type`). A
  route with another 415 code passes it (`jsonOnly({code:
  "unsupported-media-type"})` for pr-reviews' restore); one that answered no
  code gains one. It is tagged `JSON_GATE`, as the host's postJson gate is.
  Plugins reach the kit through `plugin-sdk.js` (`HttpError`, `jsonOnly`,
  `route`, `sendError`).
- `createCommandCache`/`commandRoute`: the commandId replay the tasks route
  uses.

`src/server/http/route-table.js` records every route and middleware as it
registers:
- `recordApp(app)` runs right after `express()`. Each plugin's `ctx.router` is
  recorded in the host through `core.routeTable`.
- `seal()` after `registerAll` puts Express's methods back.
- A row is `{kind, method, path, stack, plugin?, jsonOnly?, featureStub?}`.
- A probe instance (`INSTANCE_MODE === "probe"`, no env row) serves
  `GET /api/_test/routes`: sorted routes (a plugin row with `served`), the
  middleware in order, the host's `ownedPaths()`, and `order`, Express's
  dispatch order as keys (`"METHOD path"`, `"<kind> path name"`):
  `{core: [...], plugins: {<id>: [...]}}`, each plugin's router on its own
  (it dispatches at the host middleware's place in core), and `upgrades`
  (5.5): the upgrade router's `paths()` (each literal path, then
  `/api/terminals/:id/socket`) and each plugin's owned `upgradePaths`.

### The route walk

`test/integration/routes.test.mjs` (5.5, in `node-test-integration`) boots
one probe server with the token enforced and walks every row the seam lists:
the three loopback Hosts pass and a wrong port or foreign Host is 421;
`Sec-Fetch-Site: same-site` is 403, and so are a foreign Origin and `Origin:
null` on a mutating route; no token is 401 (the two exempt routes aside);
malformed JSON is the 400 envelope (an unserved plugin route's stub: 503);
text/plain to a `jsonOnly` route is 415. The hook routes reach their handler
with the token and no Origin, for every signal type; each upgrade path
refuses a foreign or `null` Origin, a cross-site fetch, a foreign Host and a
missing token. A new route rides it with no edit; a behaviour suite names the
routes it tests in a one-line `const COVERS = [...]`, and
`test/route-coverage.json` lists the rest: a route in neither, or a listed one
now covered, fails, so the list only shrinks.

`scripts/fixtures/http-envelope-contract.mjs` has a row per core `/api`
route (`ROUTES`) and, in `PLUGIN_ROUTES`, a table per plugin that owns `/api`
paths, keyed and shaped alike. `probe-http-envelope` checks core against a
boot with every plugin off, then each plugin's table against a boot with that
plugin alone on (`--plugin <id>` runs one):
- a new route needs its row, and a plugin owning `/api` paths its table;
- no row newly claims `legacyObjectError` (exempt from the count below);
- the count of `migrated: false` rows (legacy object ones aside) may not grow
  past the merge-base's;
- a `legacyBodyless` row (Restart, the shims' signal and claude-accounts
  posts) never gets a JSON gate: the contract refuses `jsonOnly` on it, and
  each row's `jsonOnly` must match its recorded stack;
- a route whose own body-error mapper answers malformed JSON (PATCH settings,
  pr-reviews' `invalid-request`) has its exact body in `LEGACY_BODY_ERRORS`.

Since 4.5b every core and plugin route answers the envelope (but Gmail's
`auth/start` and OAuth callback, pages a tab opens: a refusal there is a
sentence for the person, rows not migrated): a row's `codes` list is its enum
(`probe-http-envelope` checks each code it is answered against it), soft 200 `{ok: false}` answers carry a code too, `reason`
stays where old tabs read it, statuses and texts are as before. pr-reviews'
`handle()` and Ask Slack's wrapper are `route()`, their error classes
`HttpError`s (codes kept). The legacy objects keep `error` an object and add
the top-level `code` and `message` (equal to the object's): the API token's
401 (`AUTH_REQUIRED_BODY`, the upgrade's too), the host's plugin and feature
stubs (`plugin_disabled|plugin_unavailable|plugin_failed|
plugin_feature_disabled`, their upgrade 503s too) and claude-accounts' stub.
claude-accounts' soft 200s gain only `code` (a runner shows a claim's
`error` as its own). The shutdown fence answers 503 `restarting` (Restart's own
POST without `ok`: every Restart button reads `ok: false` as a preflight
refusal); a secrets-store throw's code is
the store's, else `error`, never an errno. The FE side is
`public/js/core/api.js` ([public/js/CLAUDE.md](../../public/js/CLAUDE.md)); a
raw `fetch` anywhere else in the FE is an ESLint error
(`no-restricted-globals`, ratcheted).

## Why, and the modes

The wall stops other web pages. It cannot tell this user's browser and shims
from another local process (another user, a stray tool) connecting to
`127.0.0.1:PORT`. A per-boot token can: the browser carries it as a cookie, the
shims and helpers as a header read from a 0600 file.

`SCRIPTORIUM_API_AUTH=off|report|enforce` (process, or an env file outside probe
mode): unset is **`enforce`** in primary and dev mode (2.14), `off` in probe mode;
any other value runs that default. **Report** (2.13) classifies every `/api`
request and upgrade and logs the misses, refusing nothing. **Enforce** refuses
them ([below](#enforce)). Off still writes the files; it only skips the
classification, the cookie and the gate. Each boot logs `[api-auth] mode=<m>`;
enforce adds `enforceSince=<iso>`, `ring=fresh voided=<n>` at the flip, and
the hint `authorize a browser with npm run open -- --state-dir <dir>`. An
install can stay in report mode with `SCRIPTORIUM_API_AUTH=report` in its
service env (never `.env.local`, which every worktree and probe reads).

## The files and the ring

`config.commitBoot({reporter})` runs in `server.js` right after the instance
lock (no write happens at config load: the restart preflight imports
`config.js`). It builds `createApiAuth` and calls `commit()`, which:
- loads `STATE_DIR/api-token.json` through `state-files.js` (row `api-token`,
  v1, newer mode `writeThrough`: a boot must always write its token, so a newer
  file keeps its version, `enforceSince` and unknown fields and gains the
  token; a corrupt one is quarantined with its card);
- mints 32 random bytes as hex and appends `{value, issuedAt}`;
- stamps each loaded token without one with `supersededAt` (this boot replaced
  it) and prunes the ring to the tokens current in the last 30 days (aged from
  `supersededAt`, so a token a long uptime's tabs held outlives it by 30 days),
  the current one always kept, at most 4096 (newest), then writes `{version: 1,
  mode, enforceSince, tokens}` at 0600 (`writeAtomicJson`);
- writes `STATE_DIR/api-token.header`, one line `x-scriptorium-token:
  <current>`, at 0600 (`writeAtomicText`).

**The flip** (`nextTokenRing`): the first enforce boot after a file that records
another mode, or none (a fresh install, a quarantined file), keeps only its own
token and sets `enforceSince`, so every token report mode handed to a browser
that asked stops working. Later enforce boots keep the ring and
`enforceSince`; a report boot keeps `enforceSince` as written, and the next
flip resets it.

A failed write is logged (`[api-auth] could not write the token files`) and the
boot goes on; in enforce mode the shims' calls are then refused (and
`rv-signal-post` spools them). Comparison is constant-time
(`timingSafeEqual`) against every ring entry, answering current, old or none.
The file sandbox refuses `api-token.json`, `api-token.header` and 2.14's
`api-launch.json` (`isPrivateFilePath` in `server.js`).

## The cookie

`scriptorium_token_<PORT>=<current>; HttpOnly; SameSite=Strict; Path=/;
Max-Age=34560000` (400 days, the browser cap; named per port because cookies
are not port-scoped, and `localhost` and `127.0.0.1` each get their own). In
report mode it is set on every app-shell load (`index.html`, through the static
`setHeaders`) and on any `/api` response whose request carried no token cookie,
or only an older ring token (the upgrade across restarts: tabs never reload for
it). In enforce mode only a request that already authenticated gets it (an
app-shell load carrying a ring cookie, an `/api` request by ring cookie or
header), plus the launch redirect; a 401 and the locked page never carry it.
A WebSocket upgrade is classified but can carry no `Set-Cookie`.

**The cross-port limit** (D7 as written): any page the browser loads from
another `localhost` port, a tool frame inside the app included, receives the
cookie, so a local program another user runs could harvest it once the user
visits its page. The flip's fresh ring and never issuing the cookie to an
unauthenticated request bound it; `SECURITY.md` says so.

## The classes

`classifyApiRequest` (pure), for every `/api` request (the middleware right
behind the wall, `checkHttp`) and upgrade (`checkUpgrade`, after the wall's check), on the
path as routing reads it: Express routes parseurl's pathname (kept as sent,
and read from an absolute-form target whose authority WHATWG URL rejects, such
as `http://1.2.3.4.5/api/x`), the upgrade handler `new URL(url, base)` (dot
segments resolved). A target is `/api` when either reading says so, and one
neither parses is checked as `/api` (`targetOf`); exempt and `shim` need every
`/api` reading to agree:

| class | when |
|---|---|
| `ok` | the current token, as cookie or `x-scriptorium-token` header |
| `ring-old` | an older ring token (the cookie is upgraded) |
| `first-contact` | a browser request (Sec-Fetch-Site or Origin) with no token: it gets the cookie in report mode; enforce refuses it (401, no Set-Cookie) |
| `browser` (miss) | a browser request whose token cookie or header is not in the ring |
| `shim` (miss) | `/api/terminals/<id>/signal` or `/claude-accounts`, no browser headers, no ring token |
| `cli` (miss) | no browser headers, no token |
| `unknown` (miss) | no browser headers, a token not in the ring |

Exempt, never classified: `GET /api/gmail/oauth/callback` (state + PKCE;
Google's cross-site redirect carries no Strict cookie) and `POST
/api/csp-report` (the browser posts it without credentials). Non-`/api` paths
are not classified. Paths are lowercased, as Express matches them.

## Enforce

`checkHttp` (the middleware right behind the wall) and `checkUpgrade` (the
upgrade router's token stage) refuse every class but `ok` and `ring-old`:
- `/api/*`: 401 `{ok: false, error: {code: "auth-required", message}, code:
  "auth-required", message}` (`AUTH_REQUIRED_BODY`), `no-store`, no `Set-Cookie`;
- an upgrade: `HTTP/1.1 401 Unauthorized` with that body (no-store), then the
  socket closes;
- each is counted `[api-auth] refused class=<c>` (`first-contact` too).

The exemptions stay: static assets, the Gmail OAuth callback and the CSP
report route.

**The app shell** (`shellGate`, a middleware ahead of the static mount): a GET
or HEAD whose path, percent-decoded once, ends in `/` or `.html`. A ring cookie
goes on to `index.html` (whose load refreshes the cookie). `?launch=<nonce>`
that `npm run open` minted sets the cookie and answers 303 to `/`. Anything
else gets the **locked page**: 401, `no-store`, `X-Frame-Options: DENY`,
`default-src 'none'`, one static paragraph ("This tab is not authorized. Run
`npm run open` in the checkout."), no app code and no data. A bad or reused
nonce counts as `refused class=launch path=/`.

**`npm run open -- [--print] [--state-dir <d>] [--port <p>] [--host <h>]`**
(`scripts/open.mjs`): the state dir from `--state-dir`, else
`SCRIPTORIUM_STATE_DIR`, else `config.js`'s (no env file read); the port from
its live `server.lock` (`--port` only checks it: a mismatch is exit 2, nothing
minted). It mints 32 random bytes as hex and
appends their sha256 with a 60 s expiry to `STATE_DIR/api-launch.json`
(STATE_FILES row `api-launch`, 0600, under an O_EXCL `.lock` from
`config/file-lock.js`; at most 64 unexpired entries; never the nonce). Then it
opens `http://<host>:<port>/?launch=<nonce>` (`--host`, default `localhost`;
the cookie is that host name's, so `127.0.0.1` or a `SCRIPTORIUM_BASE_URL` name
takes its own run) with macOS `open` or Linux `xdg-open`, or prints it with
`--print` (another browser's address bar). The server takes the entry once
(`takeLaunchNonce`), sets the cookie and redirects; it never logs the query.
Options typed before npm's `--` reach npm, not the script: it refuses them
(exit 2).

**Dev mode.** `scripts/dev.sh` prints `authorize a browser with: npm run open
-- --state-dir <dir>` and never a nonce. A headless check of a dev instance
runs `node scripts/open.mjs --print --state-dir <dev state dir>` right before
its first `goto` (good once, for 60 s): the state dir's header authenticates
`/api` and the sockets, never a page load. Probe servers run with auth off;
`probe-lib`'s harness sends the state dir's header (`stateTokenHeaders`) on its
start poll, `createTerminal`, `deleteTerminal` and `shutdown`, and
`connectTerminal` takes `{ headers }`, so a probe can boot one in enforce mode.

**The old-peer grace.** A `shim` request (no ring token on
`/api/terminals/<id>/signal` or `/claude-accounts`) passes until
`enforceSince + 14 days` when `server.js`'s `apiAuthOldPeer` agrees: a live
terminal whose registry entry has no `tokenEnv` (its shell predates the header
env), and for a signal, `invocation=` equal to its current (or just-exited)
`agentInvocationToken` when it has one. The account broker carries its
invocation in the body, which its own route checks on every action
(`claude-session-service.js`). A pass still counts as a `shim` miss. After the
grace the request is refused (a current `rv-signal-post` spools it; an old
shell's shims whose spool dir has the header file beside it send the header
and never need the grace). `apiAuthOldPeer` is asked after the grace too, and
notes each old peer it sees: the `api-auth-old-peers` system card (fyi, enforce
only, refreshed on a new one and each minute) names the live ones seen this
boot, to close and reopen, with the grace's end in local time, then that the
grace has ended; it clears once none is left.

**The FE.** The restart prober (`public/js/core/server-restart.js`) treats a
401 from `/api/config` as final: it closes its window and shows the banner
"Session expired: run `npm run open` in the checkout."

## The log and the report

Misses and first contacts are counted per kind, class and path prefix and
flushed every minute and at exit (before the `[shutdown] exit=` line), to
stdout (`launchd.out.log`):
`[api-auth] miss|refused|first-contact class=<c> path=<prefix> n=<count>
wall=<epoch ms of the window's first one>` (`refused` is 2.14's). The prefix is
`/api` plus up to three segments, each that is not a short plain word (an id, a
name, anything encoded) as `*`; past 200 keys a window logs `(other)`. No token,
cookie value or query is ever logged. The minute is the lifecycle `every()`
timer `api-auth.log-flush` (5.26: `commitBoot` hands `createApiAuth`
server.js's `every`; without one, a bare interval), registered once per
instance; `stopAll()` clears it as shutdown begins, so the exit flush also
takes the drain's counts.

`node scripts/api-auth-report.mjs --log <log> --since <epoch ms> [--json]` sums
those lines from `--since` on per kind, class and prefix, and counts the
`[boot]` lines and the boots (`[boot] modules loaded`) in the window; its
refused totals add `first-contact` and `launch`. It reads `<log>.1` first when
there is one (4.11's [rotation](../operations.md#log-rotation)), and says so
(`rotated`). 2.14's evidence gate ran it
over the soak since the callers fix.

## Who sends the header

- **The shims** (`rv-signal-post.sh`, `agent-session.sh`, `agent-signal.sh`):
  `${SCRIPTORIUM_API_TOKEN_HEADER:-${REPORT_VIEWER_SIGNAL_SPOOL_DIR%/*}/api-token.header}`,
  passed as `curl -H @<file>` when readable (else `@/dev/null`), so the token
  never enters argv. `.viewer-bin` is regenerated at boot, so a shell from
  before 2.13 runs the new shim and finds the file beside its spool dir. Only
  `rv-signal-post.sh` (agent-signal's `waiting`/`done`/`running`) spools a
  signal a future enforce refuses, to replay at boot; `agent-session.sh` and
  agent-signal's other posts are best effort.
- **The live spool redelivery** (`agent-activity.js` `signalRedeliveryAuth`):
  the server re-POSTs a record written after boot through `/signal` with its
  own header file, only when the record's URL is its own loopback port (a
  stale record for another port never carries the token).
- **`SCRIPTORIUM_API_TOKEN_HEADER`** is a wire row (one spelling) that
  `terminalHostEnv` exports: `STATE_DIR/api-token.header`.
- **Notification clicks** (`notification-os.js` `clickArgs`): the `-execute`
  curl reads the header file at click time (`setClickTokenHeaderFile`, set once
  by `server.js`), so a notification posted before a restart still works.
- **The session runner's account broker** (`claude-session-runner.js`
  `apiTokenHeaderFile`): the env's header file, else beside the spool dir,
  read per request.
- **The requests boot reconcile** (`plugins/requests/server/requests.js`
  `instanceOnOwnPort`): its own state dir's header file. The merge queue's
  boot-health ping sends the child's (its temp state dir's file, read per
  ping).
- **`scripts/live-snapshot.mjs --state-dir`** and the runner's `rl` send it, as
  does **`scripts/settings.mjs`** (`compare`, `get`, `set`: its state dir's
  header file, no `Origin` or `Sec-Fetch-Site`; [settings](settings.md)) and
  **`scripts/doctor.mjs`** (its port check).
- **`scripts/server.sh status`** and **`scripts/service.sh`**'s `/api/config`
  reads (install's port check, the install and reload waits): `curl -H
  @$STATE_DIR/api-token.header`, else `@/dev/null` (a dir the server has not
  written yet), as the shims do.

**Old peers.** A registry entry whose shell was spawned with the header env
records `tokenEnv: 1` (a new terminal, and any new ptyhost daemon; additive,
written only when set). The grace above lets an entry without it call
`/signal` and `/claude-accounts` without the header for 14 days after the flip.

## Rollback

- **Fast, no revert:** `SCRIPTORIUM_API_AUTH=report` (or `off`) in
  `.env.local`, or in the service env when the plist sets it (an env var wins:
  `scripts/service.sh install --force --env SCRIPTORIUM_API_AUTH=report`, or
  PlistBuddy on a hand-made plist, then `scripts/service.sh reload`), then
  restart; a `dev.sh` shell exports it. Nothing is refused from that boot on; a later enforce boot is a
  flip again (a fresh ring: every browser runs `npm run open` once).
- **Revert and restart:** the old server ignores the header, the cookie and
  `api-launch.json`, and the files stay in STATE_DIR unread. A 2.13 server
  runs `enforce` as report.

## Verification gates

Run the row for what you touched, nothing more (shared rows: the [root
CLAUDE.md](../../CLAUDE.md)).

| touched | gate | cost |
|---|---|---|
| `http-trust.js`, the trust-wall middleware, `src/server/http/upgrade-router.js` and its wiring in `server.js` | `npm run test:unit` (`upgrade-router.test.mjs`: stage order, a malformed URL, unknown paths, shutting down) + `probe-server-layering` (S13, unit tier) + `probe-http-trust` (pure; unit tier: the Host/Origin sets, both truth tables, the CSP helpers) + `node scripts/probe-trust-wall.mjs` (an isolated server over raw `node:http`: 421s, the six WebSocket paths, cross-site reads/writes refused, hooks still pass, `Host: [`; the app shell's CSP hash and XFO, a real headless-Chrome `[csp]` report, `Origin: null` reports) + the terminal-host row in [terminal-backend.md](terminal-backend.md#verification-gates) for the upgrade handler | <1s + ~15s |
| `api-token.js`, `commitBoot`/`API_AUTH` in `config.js`, the token middleware, app-shell gate and cookie, upgrade check, `apiAuthOldPeer` and the old-peers card, private files in `server.js` | `npm run lint:server` + `node scripts/probe-api-token.mjs` (standalone: modes, the cookie, ring pruning with an injected clock, every class and exemption, the log aggregate, a newer file written through, a probe boot off; report mode end to end over a real server, the ring upgrade across a restart, the shims and a new shell's env, `tokenEnv`, the file sandbox, no token in the log; enforce pure (the flip, launch nonces, every refusal, the grace and its bound, the shell gate) and over a real server (401 on `/api` and four sockets, the header file's shim POST, old peers in and after the grace, their card, the locked page, `open.mjs --print`'s single-use link)) + `node scripts/probe-api-token-browser.mjs` (a launched tab rides two restarts, no reload; a flip shows the banner) + `scripts/probe-unit.sh config-schema` + `scripts/probe-workspaces-all.sh state-newer` + the full `scripts/probe-all.sh`, `probe-notif-all.sh`, `probe-workspaces-all.sh` and `probe-task-transport` (every socket passes the token stage) | ~1s + ~3 min + ~1 min + ~1s + ~10s + minutes |
| `src/server/http/{route,route-table}.js`, their `server.js` wiring (the global error handler, the tasks command cache, the seam), the host's `routeTable`, `scripts/fixtures/http-envelope-contract.mjs`, `scripts/plugins-off-lib.mjs` | `npm run lint:server` + `npm run test:unit` (`http-route`, `route-table`) + `probe-http-envelope` (isolated boots, every plugin off, then each `PLUGIN_ROUTES` plugin alone: the contract, malformed, invalid and text/plain bodies, the stubs, the ratchet) + `scripts/probe-plugins-all.sh plugins-off` + `probe-plugin-host` + `probe-route-table` (the snapshots, [refactor-history](refactor-history.md#module-moves-415)) | ~1s + ~20s + ~3 min |
| a new or changed route or upgrade path, `test/integration/**`, `test/helpers/probe-server.mjs`, `test/route-coverage.json` | `npm run test:integration -- node-test-integration` (the route walk and the behaviour suites: ~1 min) + the area's own row | ~1 min |
| any `/api` route's error answer or JSON gate (core's, or a plugin's) | `probe-http-envelope` (`--plugin <id>` for one plugin's: ~25s) + `probe-route-table` (a new `jsonOnly` or `route()` changes its stack: `--write`) + the area's own row | ~3 min |
| `scripts/open.mjs`, the `open` npm script, the `dev.sh` hint | `node scripts/probe-api-token.mjs` + `node scripts/probe-api-token-browser.mjs` | ~3 min + ~1 min |
| `public/js/core/server-restart.js`'s 401 banner | `npm run gate:fe` + `node scripts/probe-api-token-browser.mjs` + `probe-restart-reload`, `probe-restart-button-browser`, `probe-restart-seamless-browser` | minutes |
| `stateTokenHeaders` in `scripts/probe-lib.mjs` | `node scripts/probe-api-token-browser.mjs` (a harness booted in enforce) + `npm test` (every probe's harness) | ~1 min + ~4 min |
| `scripts/api-auth-report.mjs` | `node scripts/probe-api-token.mjs` (a fixture log, and the probe's own log) | ~15s |
| the shims' header lines | the `viewer-bin.js`/shims row in [agents.md](agents.md#verification-gates) (`probe-viewer-bin`, golden fixtures updated; `signal-spool` checks the header) | <1s + minutes |
| `notification-os.js` `clickArgs` | `node scripts/probe-api-token.mjs` (the click command against a capture server) + `scripts/probe-notif-all.sh` | ~15s + minutes |
| the runner's `apiTokenHeaderFile`/broker header | `run-probe.sh probe-claude-session-runner` + the claude row in [claude-accounts.md](claude-accounts.md#verification-gates) | ~10s |
| `signalRedeliveryAuth` in `agent-activity.js` | `node scripts/probe-api-token.mjs` (a record spooled after boot is redelivered and not counted as a miss) + the signal-spool row in [agents.md](agents.md#verification-gates) | ~15s + minutes |
| the header lines in `scripts/server.sh` / `scripts/service.sh` | the service-scripts row in [service.md](service.md#verification-gates) (`probe-service-plist`: status and reload send the state dir's header, none without the file) | ~12s (+ ~20s) |
| the boot-health ping's header in `plugins/requests/server/requests.js` | the `plugins/requests/**` row in [workspaces.md](workspaces.md#verification-gates) (requests-clean-main: the ping sends the child's own header) | ~14s + ~22s |
