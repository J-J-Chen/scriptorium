# Slack Events relay (Cloudflare Worker + Durable Object)

An always-on buffer between Slack and the laptop. Slack delivers the app's
events to this Worker over HTTP (the Events API Request URL); the Worker
checks Slack's signature, stores the event durably in one Durable Object, and
answers 200 only after the store commits. The laptop connects out to the
Worker over a WebSocket whenever it is awake and receives every buffered event
in order, then live ones, in Socket Mode's frame shapes, and ACKs each one.

Why: with Socket Mode, nobody ACKs Slack's deliveries while the MacBook sleeps
lid-closed. After more than 95% failed deliveries in an hour Slack disables
the app's event subscriptions, and turning them back on is manual (it happened
on 2026-10-21; see "Slack stopped sending events" in
[docs/agents/slack.md](../../docs/agents/slack.md)). The relay always answers,
so Slack never sees a failure, and the laptop catches up on wake. Cloudflare
being the single point of failure is accepted.

**Nothing account-specific lives in the repo.** There is no account id,
workers.dev subdomain, route or custom domain in `wrangler.toml` or anywhere
else. [`scripts/slack-relay.sh`](../../scripts/slack-relay.sh) deploys to
whichever Cloudflare account you are logged into, and the Worker's host comes
from that deploy. Until the
laptop holds the relay pair, `SLACK_RELAY_URL` and `SLACK_RELAY_TOKEN` (in its
secret store, or as `.env.local` lines, which win while they are there), the
laptop uses Socket Mode exactly as before.

## Files

| file | what |
|---|---|
| `wrangler.toml` | default name `slack-events-relay`, `workers_dev = true`, the `RELAY` SQLite Durable Object + migration, Workers Logs off |
| `src/index.js` | the module entry: the fetch handler + the DO class export |
| `src/worker.js` | public routes: Slack signature check, url_verification, bearer auth, hand-off to the DO |
| `src/auth.js` | Slack v0 signature + timestamp window, timing-safe compares, bearer parsing |
| `src/relay.js` | the `SlackEventsRelay` Durable Object: ingest, WebSocket hibernation, frames, ACK, window, alarm |
| `src/store.js` | the SQLite buffer (`events`, `meta`) and its rows-written budget |
| `package.json` | pins `wrangler` as a devDependency; `node_modules/` is gitignored |

The source has no `cloudflare:*` import and the DO is a plain class taking
`(ctx, env)`, so plain Node loads it for the pure probe.

## Protocol (version 1)

### Routes

| route | auth | behaviour |
|---|---|---|
| `POST /slack/events` | Slack signature | Reads the raw body (at most 1 MiB, else 413). `X-Slack-Request-Timestamp` must be within 300 s of now, and `X-Slack-Signature` must equal `v0=` + hex(HMAC-SHA256(`SLACK_SIGNING_SECRET`, `v0:<ts>:<raw body>`)), compared in constant time; otherwise 401. `url_verification` answers 200 `{"challenge": ...}`. Any other JSON body with a `type` (`event_callback`, `app_rate_limited`) goes to the DO, and the Worker answers 200 only after the DO has committed it; a DO failure is a 500, so Slack retries. Invalid JSON or no `type`: 400. |
| `GET /relay/connect` | `Authorization: Bearer <RELAY_TOKEN>` | WebSocket upgrade (426 without one, 401 without the token). A token in the URL is never accepted. |
| `GET /relay/health` | optional bearer | Without a valid bearer: `200 ok` (for an uptime check; the DO is not touched). With it: `{version, connected, buffered, oldestReceivedAt, lastEventAt, lastAckAt, dropped}`. |

Secrets (set with `wrangler secret put`, never in `wrangler.toml`):
`SLACK_SIGNING_SECRET` (the Slack app's Basic Information -> Signing Secret)
and `RELAY_TOKEN` (at least 32 characters; a shorter or missing one refuses
every laptop request). Optional vars: `RELAY_RETENTION_HOURS` (default 24),
`RELAY_MAX_EVENTS` (default 50000).

### Storage

One DO instance (`idFromName("default")`), SQLite-backed. Each record is the
Slack body, keyed by a monotonically increasing `seq` (seqs can have gaps: a
retry of a stored event uses one up without storing anything), with
`event_id` unique: a Slack retry of a stored event is a no-op. A body without
an `event_id` (`app_rate_limited`) is always stored. Each record keeps the
`X-Slack-Retry-Num` / `X-Slack-Retry-Reason` of the request that stored it and
its `receivedAt`. An ACKed record is deleted, so a Slack retry that arrives
after the ACK is stored and delivered again: the laptop dedupes by `event_id`.

Rows written are billed (and capped on Workers Free, see "Plan" below), so a
relayed event costs 4: the insert writes the row, its `event_id` index entry
and AUTOINCREMENT's `sqlite_sequence` row, and the ACK deletes the row
(measured under workerd, pinned by `probe-slack-relay-wrangler`). There is no
index on `received_at` (it rises with `seq`, so purges walk seq order) and no
stored counter: `buffered` is counted on hello and health only.
`lastEventAt`/`lastAckAt` are exact in memory and persisted at most once a
minute each, `appId` only when it changes, `dropped` once per purge or cap.

### Frames, relay -> laptop (JSON text)

On connect:

```json
{"type":"hello","num_connections":1,"connection_info":{"app_id":"AFICTION01"},
 "relay":{"version":1,"buffered":12,"oldestReceivedAt":1790000000000,"dropped":0,"now":1790000060000}}
```

`app_id` is the `api_app_id` of the newest event the relay has stored (kept
after it is ACKed), or `null` before the first one. `dropped` counts records
removed by retention or the cap since the DO was created. `now` is the relay's
clock when it sent the hello, the clock every `receivedAt` is on, so the laptop
can age frames without trusting its own clock; a hello without it comes from an
older Worker.

Per event:

```json
{"type":"events_api","envelope_id":"r42","payload":{"type":"event_callback","event_id":"Ev0ADA","...":"..."},
 "retry_attempt":0,"retry_reason":"","accepts_response_payload":false,
 "relay":{"seq":42,"receivedAt":1790000000000,"replay":true}}
```

`payload` is Slack's body unchanged. `retry_attempt`/`retry_reason` are
Slack's retry headers for the stored request; a relay resend does not change
them. `relay.replay` is true for a record the relay received before this
connection was accepted (the backlog, and anything re-sent after a
reconnect), false for a live event. The relay never sends `disconnect`.

### Frames, laptop -> relay

- ACK, Socket Mode's shape: `{"envelope_id":"r42"}` deletes that record.
  Unknown or malformed ids are ignored.
- Keepalive: WebSocket protocol pings get pongs from the runtime itself, and
  `{"type":"ping"}` (exactly this string) gets `{"type":"pong"}` through
  `setWebSocketAutoResponse`. Neither wakes a hibernated DO (verified below).
  The laptop's heartbeat (`slack-socket-heartbeat.js`) sends both every
  interval and counts either answer, so a link left half-open by a sleep is
  terminated and redialled after its dead timeout.

### Delivery rules

- **Window**: at most 50 un-ACKed frames in flight. The backlog goes out in
  seq order, then live events; every ACK sends the next record.
- **Single consumer**: a new connection closes every older one with code
  `4000`, reason `replaced`. Records sent on the old connection and never
  ACKed are sent again on the new one with the same `envelope_id`. The laptop
  should not reconnect immediately after a 4000 close, or two consumers (say,
  two servers with the same env) replace each other in a loop.
- **Retention**: an alarm armed by the first stored event purges records
  older than `RELAY_RETENTION_HOURS` and re-arms while records remain (at most
  every 15 min). `RELAY_MAX_EVENTS` is enforced on every insert, oldest first,
  by seq span (it reads min/max seq instead of counting): a record more than
  `RELAY_MAX_EVENTS` seqs behind the newest goes, so with seq gaps a little
  before the count itself passes the cap. Both count into `dropped`.
- **Durability**: the SQL writes of a request commit before the DO's
  response, and before any WebSocket send made in the same turn, leaves the
  object (the Workers output gate). The 200 to Slack, and every frame the
  laptop sees, follow a committed write.
- **Hibernation**: the DO keeps no timers. A connection's send cursor and
  replay boundary live in its WebSocket attachment, the buffer in SQLite. The
  only in-memory state is the exact `lastEventAt`/`lastAckAt`, so after an
  eviction health can show them up to a minute old (`lastEventAt` never older
  than the newest buffered record).
- **Never logs**: no body, header or secret is logged, and `[observability]`
  is off.

## Runbook

Prerequisites: Node 20+, a Cloudflare account, and either `npx wrangler
login` run once in this directory or `CLOUDFLARE_API_TOKEN` (plus
`CLOUDFLARE_ACCOUNT_ID` when the token reaches several accounts) exported in
your shell. Nothing about the account is saved in the repo.

**Plan.** Rows written are the limit that matters. A relayed event costs 4
Durable Object rows written (see Storage), plus at most ~3,000 a day of
bookkeeping (`lastEventAt`/`lastAckAt`, once a minute each). Workers Free
allows 100,000 rows written a day: about 24,000 events a day, ~1,000 an hour
averaged over the day. A busy workspace can pass that rate in busy hours, so
a busy day can run out, and then every ingest fails, Slack sees 500s and, past
95% failures in an hour, disables the events: the incident the relay exists to
prevent. Use **Workers Paid** ($5/month, 50 million rows written a month
included, ~400,000 events a day). SQLite-backed Durable Objects run on both
plans; `setup` prints a one-line reminder.

1. **Deploy**: `scripts/slack-relay.sh setup` (add `--name <worker>` for
   another name, `--dry-run` to preview). It installs the pinned wrangler here
   if needed, shows `wrangler whoami` and asks before deploying, deploys, asks
   for the Slack app's Signing Secret (hidden input, and so is the re-ask:
   Enter alone explains and asks again, Enter again keeps the current one; a
   y/n-sized answer is never set) and sets it with `wrangler secret put` over
   stdin. Then it **self-tests the Request URL**: it signs a
   `url_verification` with the pasted secret exactly as Slack does (node
   computes the HMAC, the secret on its stdin; curl gets the headers on stdin)
   and POSTs it to `/slack/events` until HTTP 200 echoes the challenge. It
   retries no answer, 404 and 5xx for 5 min from the first try (a brand-new
   workers.dev Worker answered 404 for ~3 min after its deploy) and a 401 for
   60 s from the first one (the new secret propagating), tries 5 s apart with
   a progress line every ~15 s; both are deadlines, as a try that times out
   takes 10 s. The script refuses to run under `bash -x`/`set -x` (xtrace
   would print the secret on every try). Only then does it
   print the plan note above, the Request URL
   (`https://<worker host>/slack/events`; wrangler's deploy output shows only
   the bare host, which Slack cannot verify) and the Slack steps below, and
   wait at one question for step 3. When the self-test fails it says what
   failed and what to run, prints the URL under a warning, does not ask, and
   exits 1. With no secret entered there is nothing to sign, so it only checks
   that `GET /relay/health` answers `ok`. The Signing Secret is all Slack's
   verification needs; until step 3 the Worker has no `RELAY_TOKEN` and
   refuses `/relay/connect`. `setup` itself never touches `RELAY_TOKEN` or
   the laptop's relay pair, so re-running it leaves the laptop's link alone;
   for only a new Signing Secret, `scripts/slack-relay.sh signing-secret` sets
   and self-tests it without a deploy (`--url https://<worker host>`, else the
   host the laptop's pair points at, else it asks). After the hidden prompt it
   shows `wrangler whoami` and the host it will test and asks (after an
   account move the laptop may still name the old account's same-named
   Worker), then stops unless `wrangler secret list` finds the Worker on that
   account: on one without it, `secret put` would create an empty Worker.
2. **Point Slack at the relay**: https://api.slack.com/apps -> the app ->
   Socket Mode: OFF. Then Event Subscriptions -> Request URL: paste the URL
   from step 1; Slack sends a signed `url_verification` and shows Verified.
   Keep the subscribed events as they are and Save Changes. From here on,
   events buffer in the relay even while the laptop is off.
3. **Activate the laptop**: answer y to setup's question ("Slack shows
   Verified and Socket Mode is off? Activate the laptop now?"), or answer N
   and later run the `scripts/slack-relay.sh activate --url https://<worker
   host>` line it prints. After one confirmation `activate` generates a
   `RELAY_TOKEN` (`openssl rand -hex 32`), checks that the laptop's secret
   store will take the pair (`scripts/secrets.mjs set --check`), sets the
   token with `wrangler secret put` over stdin, and only then stores
   `SLACK_RELAY_URL=wss://<worker host>/relay/connect` and `SLACK_RELAY_TOKEN`
   with `scripts/secrets.mjs set` (values on stdin; the service's state dir,
   from `scripts/service-env.mjs --env`), rewriting in place any
   `SLACK_RELAY_*` lines `.env.local` already has (never adding one; through a
   worktree's symlink, its mode kept). The token is never printed. The order
   is the point: once the pair is stored, ANY restart (an agent after a merge,
   launchd after a crash) moves the laptop off Socket Mode, so it must not
   land before Slack has left it, or nobody reads Slack's Socket Mode
   deliveries and within the hour Slack disables the events.
4. **Restart the laptop server**: `scripts/server.sh restart`. It connects to
   `SLACK_RELAY_URL` instead of opening Socket Mode and replays what was
   buffered.
5. **Verify**: `scripts/slack-relay.sh status` (`connected: true`, `buffered`
   near 0, a recent `lastAckAt`) and `socketDelivery` in
   `GET /api/slack/messages/status` (transport `relay`, the relay hello stats).
   `status` reads the pair the server loads on restart (the `.env.local` line,
   else the store, the token through `secrets.mjs get --stdout-fd 3`) and
   shows only the relay's host, warns when your shell holds different
   `SLACK_RELAY_*` values (a terminal the server spawned before a rotation
   keeps the old ones), and refuses a `ws://` or `http://` URL to anything but
   a loopback host, as the server does.

**Rollback**, in this order: remove the relay pair (`node scripts/secrets.mjs
unset slack.relayUrl slack.relayToken --update-existing-env-line .env.local
--state-dir <dir>`: the store's copy and the `.env.local` lines; `<dir>` is
the `STATE_DIR` that `node scripts/service-env.mjs --env` prints, the
service's, which a worktree's default is not) and `scripts/server.sh restart`
FIRST (the relay keeps answering Slack 200 meanwhile, so nothing fails; the
restarted server retries Socket Mode until Slack offers it), THEN Slack app
settings -> Socket Mode ON. The other order leaves Slack delivering over
Socket Mode to a laptop that reads only the relay. Deleting only the lines is
not enough: the stored pair then answers. The Worker can stay deployed (it
just stops receiving events) or go with `teardown` afterwards; `teardown`
deletes it first, so it is no substitute for the first step.

**Rotate the laptop token**: `scripts/slack-relay.sh rotate-token`, an alias
of `activate` (without `--url` it takes the host from the laptop's pair, which
must be the Worker's: `<name>.<subdomain>.workers.dev`). One confirmation; on
No nothing changes. The secret change restarts the Worker and drops the
laptop's link; restart the laptop server once the new pair is stored.

**Move to another Cloudflare account** (e.g. a new one), in this order:

1. Log wrangler into the new account (or export its token) and run `setup`
   there. While it waits at its question, replace the Request URL in Slack's
   Event Subscriptions with the new one (Slack re-verifies it; Socket Mode
   stays OFF), then answer y (or run the `activate --url` line later).
2. `scripts/server.sh restart`, then `scripts/slack-relay.sh status`.
3. Log back into the old account and run `teardown --name <old name>` (it asks
   you to type the name; `wrangler delete` removes the Worker and its buffered
   events). The laptop's pair already points at the new relay, so teardown
   leaves it alone. If both Workers have the same name, add `--url
   https://<old host>` (the old Request URL's host); without it teardown shows
   the host the laptop's pair points at and asks, and the answer is N.

Records still buffered in the old relay are lost, so switch while the laptop is
connected and `buffered` is near 0.

**Teardown** is the last step of a rollback or a move: until Slack points
elsewhere (Socket Mode ON, or the new Request URL), its deliveries fail and
Slack may disable the app's events again. It offers to remove the
`SLACK_RELAY_*` lines only when they point at the deleted Worker (the `--url`
host, else `<name>.<subdomain>.workers.dev`), and then prints the rollback
order.

## Troubleshooting

**Slack: "Your URL didn't respond with the value of the challenge
parameter."** Slack's Request URL check got no 200 with its challenge back.

- **The Signing Secret is not set, or not the right one.** A Worker that never
  had one answers 401, as does one holding another value. Run
  `scripts/slack-relay.sh signing-secret --url https://<worker host>` and
  paste Basic Information -> App Credentials -> **Signing Secret** (not the
  Client Secret, not the Verification Token). Check the account it shows
  before answering y. Its self-test proves the Worker holds the value you
  pasted, not that it is the app's Signing Secret: if the self-test passes and
  Slack still fails, the pasted value was the wrong one.
- **A brand-new Worker is not live yet.** A first deploy's workers.dev host
  can answer 404 (or not resolve) for a few minutes. Wait for the self-test
  (or rerun `signing-secret`), then press Retry in Slack.
- **The URL must end in `/slack/events`**: `https://<worker host>/slack/events`,
  not the bare host wrangler's deploy output shows.

## Local development

`wrangler dev` runs the Worker in local workerd with no account. Never put
`.dev.vars` in this directory with real secrets; the probe writes fictional
ones into a temp copy. The gates:

- `node scripts/probe-slack-relay-worker.mjs` (pure, unit tier): the
  Worker and DO under Node with node:sqlite storage and fake sockets.
- `node scripts/probe-slack-relay-script.mjs` (pure, unit tier):
  the setup script's arguments and `--dry-run` paths with every external
  command shimmed to fail, then its real setup/activate/teardown paths with
  shims that record each wrangler call (and its stdin) and succeed: the
  cutover order, the No answers, teardown's ownership check, `status`'s
  sources and URL rule, and each command's secret-store calls against a temp
  state dir (the lines rewritten in place, never added; the `--check`
  preflights before the Worker changes; ps shows no token). The Request URL
  self-test runs against a curl shim
  that plays the Worker's check from a per-run plan (live, 404, 5xx, no
  answer or a 10 s timeout while a new Worker propagates, 401 for another
  secret, a stranger's 200), with the real node signing, on a fake clock
  (`date` and `sleep` shims) that pins each try's timestamp, the 5 s pauses
  and the 60 s / 5 min deadlines; no secret may reach any command's argv or
  environment, a request's headers, or the output.
- `node scripts/probe-slack-relay-wrangler.mjs` (needs `npm ci` here first,
  ~55 s): the same Worker under real workerd via `wrangler dev`, local mode,
  over HTTP and a `ws` WebSocket, and its rows written per event.
- `node scripts/probe-slack-relay-workerd.mjs` (needs `npm ci` here first,
  ~25 s): end to end. An isolated report-viewer (temp state dir, a mocked Slack
  Web API) connects to the Worker in local workerd with `SLACK_RELAY_URL`/
  `SLACK_RELAY_TOKEN`, and the probe plays Slack with signed bodies. It also
  runs setup's self-test for real (`signing-secret --url http://127.0.0.1:<port>`:
  a loopback URL sets nothing on any account, only tests; its windows on the
  same fake clock).
- `node scripts/probe-notif-slack-relay.mjs` (in `probe-notif-all.sh`): the
  laptop half against a fake loopback relay that speaks this protocol.

`npm run probe:slack-relay` runs all five; the wrangler-based two are manual
(they need the download) and not in a default runner. The probes share
`scripts/slack-relay-probe-lib.mjs` (the `wrangler dev` boot with its env
hygiene, Slack request signing, the mocked Web API).

### Verified under workerd (2026-10-22, wrangler 4.152.0, workerd 1.20261019.1, local mode)

- Signed `url_verification` -> 200 with the challenge; a wrong signature -> 401;
  event_id dedupe; the WebSocket upgrade passes through the Worker to the DO
  with the bearer header and is refused without it (and with the token only in
  the query string).
- `AUTOINCREMENT`, `INSERT ... ON CONFLICT DO NOTHING RETURNING` and
  `transactionSync` work in DO SQLite.
- **Protocol pings**: workerd answers a client's WebSocket ping with a pong,
  also while the DO is hibernated, and the ping does not wake it (the next
  constructor run is the later health request, not the ping). Cloudflare's
  WebSocket docs say the same for production: incoming pings get automatic
  pongs and do not interrupt hibernation.
- **App ping**: `{"type":"ping"}` is answered `{"type":"pong"}` by the
  auto-response, also without waking a hibernated DO, and `webSocketMessage`
  never sees it.
- **Hibernation**: after about 10 s with nothing but the open WebSocket the DO
  is evicted (its constructor runs again on the next request); the socket stays
  open, ACKs after the wake delete records, and the attachment's send cursor and
  replay boundary survive (live events after the wake are `replay:false`, no
  resends).
- **Replacement**: a second connection closes the first with 4000 `replaced`
  and gets the un-ACKed records again with the same envelope ids.
- **Window**: 55 events with no ACKs -> exactly 50 frames; one ACK -> one more.
- **Alarms** fire in local mode: with `RELAY_RETENTION_HOURS = "0.0005"` the
  buffer emptied within about 4 s, and `RELAY_MAX_EVENTS = "3"` capped five
  inserts at three, counting both in `dropped`.
- With `compatibility_date` 2026-04-07 or later the runtime replies to a Close
  frame itself; `webSocketClose` still calls `close()` inside a try (harmless).
- **Rows written** (2026-10-23, same versions): a live event, stored, relayed
  and ACKed, costs exactly 4 (the SQL cursors' `rowsWritten`, summed by the
  probe's instrumented copy over 40 events; the first version cost 10).

### Verified end to end (2026-10-22, the laptop server against local workerd)

`probe-slack-relay-workerd`, 41 checks, same wrangler/workerd versions:

- **Edge**: a forged signature, a correctly signed body with a 10-minute-old
  timestamp, a wrong bearer and the token only in the URL are all refused
  (401), and nothing they carried is buffered.
- **Setup's self-test** (2026-10-23), the script's real node + curl path
  against workerd: the secret workerd holds comes back Verified before the
  Request URL is printed; another secret fails with 401 through the window
  (exit 1, the different-secret diagnosis); nothing entered checks only
  `/relay/health`.
- **Live**: the server dials workerd with its bearer header (never
  `apps.connections.open`); a signed event becomes a card about 10 ms after the
  POST, and the server's ACK deletes the record (`buffered` 0, `lastAckAt`
  set). `scripts/slack-relay.sh status` (its real curl path, not `--dry-run`)
  prints that health without the token, and with a token the Worker refuses
  it says so and exits 1. With a 1.2 s dead timeout the heartbeat keeps a
  quiet link alive on workerd's answers alone.
- **Dedupe**: a Slack retry of an ACKed event is stored again, relayed, ACKed
  and deduped by `event_id` with no second read; a retry of a still-buffered
  one is a no-op in the relay.
- **Laptop off**: 30 events buffer (`connected: false`); on restart the hello
  announces them and they replay in seq order with `replay: true`. The ONE
  catch-up read after the replay builds the newest cards (the reconnect
  path's enrich cap; caps are not raised for a replay), and the next full
  correctness read builds the rest.
- **Lost ACK**: the record stays buffered and the next connection re-sends it
  with the same `envelope_id`; the server dedupes it.
- **Lid-closed sleep**: the relay keeps the half-open link as `connected`
  while 600 events buffer; the heartbeat terminates the link, and on wake the
  600 events replay in order and are all ACKed, for 28 Web API calls in total
  (2 notification reads), not one read per event.
- **Replacement**: a second consumer gets the hello and the live events; the
  server is closed with 4000 `replaced` and holds its reconnect 60 s.
- **Wrong token**: workerd refuses the server's upgrade (401); the server
  retries with backoff and never logs the token.
- No secret, token or message text appears in the server's log, its status
  JSON or wrangler's output.

Not verified (needs a real account, which no probe touches): deploy, `secret
put`, the workers.dev URL (and the self-test's wait while a new one goes live),
Slack's own Request URL verification, production latency, and that production
bills the rows written the cursors report.
