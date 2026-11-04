# Slack events relay (Cloudflare Worker + laptop transport) — agent guide

This doc covers the Slack events relay: the always-on Cloudflare Worker that
takes Slack's Request URL deliveries while the laptop sleeps, the laptop
transport in `plugins/slack/server/slack-events-relay.js` (3.19) and its wiring in the plugin's `server/index.js` (3.20a), and the
`scripts/slack-relay.sh` runbook. Moved out of [slack.md](slack.md) (2026-10-26),
which keeps the notification reader, Socket Mode and delivery detector it feeds.
Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Slack events relay (`slack-events-relay.js`; the Worker: `cloudflare/slack-relay/`)

Socket Mode fails every delivery while the laptop sleeps, and an hour of that
makes Slack disable the app's events (`slack-event-delivery.js`). The relay, an
always-on Cloudflare Worker (your account), ACKs Slack's Request URL deliveries
once stored and forwards them over ONE WebSocket whenever this server is awake.
Protocol, runbook, workerd findings: its
[README](../../cloudflare/slack-relay/README.md).

**Laptop side.** `SLACK_RELAY_URL` (`wss://<worker host>/relay/connect`) +
`SLACK_RELAY_TOKEN`, both or neither (`slackRelayConfig`; `ws://` only to
loopback; unset, a half pair or a bad URL: Socket Mode). The plugin reads
them through the SecretStore's `credentialEnv`: an env-file line (the primary
only), else `secrets.json`, where `activate` stores them
([secrets](secrets.md)). Set,
the supervisor dials that URL with an `Authorization: Bearer` header
(`openSlackRelayTarget`), never `apps.connections.open`. Relay frames are
Socket Mode's (our `{envelope_id}` ACK deletes the buffered event) and run
through the same `handleSlackSocketFrame`. Logs never carry the token or the
URL's query (`describeSlackRelayUrl`).
- **Replay** (`relay.replay`, or 30s+ old on the relay's clock
  (`hello.relay.now`): a nap the socket survived): ACKed at once, hints only
  (`applySlackRelayReplayHints`: changed mark; if explicitly authorized,
  thread registry + activity markers), no card, target read or Wake
  observation. A batch (`createSlackRelayInbox`: a hello's backlog or a first
  hint, until all frames, 1.5s quiet or 60s) holds the ready catch-up; its
  drain runs ONE limited read for the newest cards, the floors the rest. No
  missed-activity proof or recycle before the drain (`liveSince`).
- **Dedupe:** `event_id`, 2,000-entry LRU; a duplicate is counted, not applied.
  **Liveness:** workerd answers the heartbeat's protocol ping and its added
  `{"type":"ping"}` (`{"type":"pong"}`), neither waking the DO. **One
  consumer:** a 4000 close holds reconnect 60s.
- **Status:** `socketDelivery.transport` (`socket`|`relay`) and, on the relay,
  `.relay` (hello stats, batches, clock offset, dedupe). The silent detector
  runs as is (an old replay never clears it), in relay copy.
- **Isolation:** off the primary only a loopback relay survives (the upstream
  guard, 2.11: a dev instance's `DEV_ALLOW_UPSTREAM=1` aside; it and
  `onUnsafeUrl` suppress both keys in the SecretStore), and a dev or probe
  reads neither from `.env.local`: another consumer's ACKs would delete live events.

**Runbook:** `scripts/slack-relay.sh setup|signing-secret|activate|status|teardown`
(`--dry-run`; `rotate-token` = `activate`) uses your wrangler login or
`CLOUDFLARE_*` env and stores no account info. Since 2.8 it keeps the
laptop's relay pair in the secret store (`scripts/secrets.mjs`
`set`/`get --stdout-fd 3`/`unset`, the state dir from `service-env.mjs
--env`) and rewrites in place the `SLACK_RELAY_*` lines `.env.local` already
has, which win over the store until P2.D removes them
(`--update-existing-env-line` never adds one); it reads the pair as the server
does, the line else the store ([secrets](secrets.md)). **Set up:** `setup`
(deploy + Signing Secret, self-tested); in the Slack app Socket Mode OFF,
Request URL `https://<worker host>/slack/events` (keep `SLACK_APP_TOKEN`: it
names the app); once Verified, `activate` (`set --check`, the token on the
Worker, THEN the store and lines: earlier, a restart leaves Socket Mode while
Slack uses it); restart. **Verify:** `status` (the host only),
`socketDelivery.transport: "relay"`. **Roll back:** `node scripts/secrets.mjs
unset slack.relayUrl slack.relayToken --update-existing-env-line .env.local
--state-dir <STATE_DIR from service-env.mjs --env>` + restart FIRST, then
Socket Mode ON; `teardown` (it deletes the Worker before offering the same
unset, after an `unset --check`) only afterwards. **Move
accounts:** `setup` on the new one, switch the Request URL, `activate`,
restart, `teardown` the old.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `plugins/slack/server/slack-events-relay.js` (+ its `index.js` wiring: the transport helpers, the isolation wall, `handleSlackEventsApiFrame`, the replay hints and drain, the 4000 floor) | `probe-slack-events-relay` (pure; unit tier) + `probe-config-env` + `probe-notif-all.sh slack-relay slack-events-silent slack-realtime slack-recovery` (`slack-relay` = the server against a fake loopback relay, end to end) | ~0.1s + ~1s + ~80s |
| `cloudflare/slack-relay/**`, `scripts/slack-relay.sh`, `scripts/slack-relay-probe-lib.mjs`, the relay frame contract | `npm run probe:slack-relay` = `probe-slack-relay-worker` + `probe-slack-relay-script` (pure; unit tier) + `probe-notif-all.sh slack-relay` + manual `probe-slack-relay-wrangler` (the Worker alone) + `probe-slack-relay-workerd` (this server against it); `npm ci` in the Worker dir first; the script's store calls: + `bash scripts/probe-unit.sh secret-store state-cli` | ~12s + ~25s + ~55s + ~25s |
