// Shared by the Slack events relay probes (docs/agents/slack.md "Slack events
// relay"; the Worker: cloudflare/slack-relay/):
//   - bootRelayWrangler: the REAL Worker under `wrangler dev` in LOCAL mode
//     (no Cloudflare account, nothing sent to Cloudflare), from a temp copy of
//     cloudflare/slack-relay with fictional secrets in its .dev.vars. Used by
//     probe-slack-relay-wrangler (the Worker alone) and
//     probe-slack-relay-workerd (laptop server + Worker end to end).
//   - slackSignedHeaders: Slack's v0 request signature over a raw body.
//   - bootMockSlackWorld: a loopback Slack Web API mock holding a small world
//     of conversations, for the probes that boot a laptop server
//     (probe-notif-slack-relay, probe-slack-relay-workerd).
//   - writeFakeClock: `date +%s` and `sleep` shims for scripts/slack-relay.sh's
//     self-test (probe-slack-relay-script, probe-slack-relay-workerd).
// Hygiene: the wrangler child gets HOME/XDG/log dirs under the caller's rv-
// temp dir, no CLOUDFLARE_* / CF_* variables and metrics off; the caller
// registers that dir with reapOnExit and pkills it on teardown. Every id,
// name, host and secret here is fictional.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, sleep } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RELAY_DIR = path.join(ROOT, "cloudflare", "slack-relay");
export const WRANGLER_JS = path.join(RELAY_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
const ACCOUNT_ENV_KEYS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CF_API_TOKEN", "CF_ACCOUNT_ID"];

// Exits the probe when the Worker's pinned wrangler is not installed.
export function requireWrangler(label) {
  if (fs.existsSync(WRANGLER_JS)) return;
  console.error(`${label}: wrangler is not installed; run (cd cloudflare/slack-relay && npm ci) first`);
  process.exit(1);
}

// Copies the Worker into `dir` (src/ through the optional patchSource(file,
// src) -> src hook, wrangler.toml plus `vars`) with a .dev.vars of fictional
// secrets. The copy, never the checkout, is what wrangler runs.
function prepareRelayCopy(dir, { vars, signingSecret, relayToken, patchSource }) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  for (const file of fs.readdirSync(path.join(RELAY_DIR, "src"))) {
    const src = fs.readFileSync(path.join(RELAY_DIR, "src", file), "utf8");
    fs.writeFileSync(path.join(dir, "src", file), patchSource ? patchSource(file, src) : src);
  }
  fs.writeFileSync(path.join(dir, "wrangler.toml"), fs.readFileSync(path.join(RELAY_DIR, "wrangler.toml"), "utf8") + vars);
  fs.writeFileSync(path.join(dir, ".dev.vars"), `SLACK_SIGNING_SECRET=${signingSecret}\nRELAY_TOKEN=${relayToken}\n`);
}

function wranglerEnv(tmp) {
  const env = {
    ...process.env,
    HOME: path.join(tmp, "home"),
    XDG_CONFIG_HOME: path.join(tmp, "xdg"),
    WRANGLER_LOG_PATH: path.join(tmp, "logs"),
    WRANGLER_SEND_METRICS: "false",
    NO_UPDATE_NOTIFIER: "1",
    CI: "1",
  };
  for (const key of ACCOUNT_ENV_KEYS) delete env[key];
  return env;
}

// `wrangler dev` (local) on a free loopback port, from <tmp>/<name>. Resolves
// once wrangler prints "Ready on" (ready:false after ~40s or an early exit,
// with wrangler's output tail on stderr). stop() SIGTERMs, then SIGKILLs.
export async function bootRelayWrangler({ tmp, name, vars = "", signingSecret, relayToken, patchSource = null }) {
  const dir = path.join(tmp, name);
  prepareRelayCopy(dir, { vars, signingSecret, relayToken, patchSource });
  const port = await freePort();
  const inspector = await freePort();
  const child = spawn(process.execPath, [
    WRANGLER_JS, "dev", "--config", path.join(dir, "wrangler.toml"), "--ip", "127.0.0.1",
    "--port", String(port), "--inspector-port", String(inspector),
    "--persist-to", path.join(dir, "state"), "--show-interactive-dev-session=false",
  ], { cwd: dir, env: wranglerEnv(tmp), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 160 && !/Ready on/.test(output) && child.exitCode === null; i += 1) await sleep(250);
  const ready = /Ready on/.test(output);
  if (!ready) console.error(output.split("\n").slice(-30).join("\n"));
  return {
    ready,
    port,
    base: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/relay/connect`,
    output: () => output,
    async stop() {
      child.kill("SIGTERM");
      for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(100);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

// A fake clock for scripts/slack-relay.sh's self-test, whose windows are
// deadlines on `date +%s`: `date` and `sleep` shims in `dir` (put it on PATH
// ahead of /bin) share <dir>/clock, which only moves by a sleep (its argument,
// returning at once; each one is logged) or by advance()'s shell line run in
// another shim. Any other `date` is the real one. reset() starts the clock at
// the real time.
export function writeFakeClock(dir) {
  const clock = path.join(dir, "clock");
  const sleeps = path.join(dir, "sleeps.log");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "date"), `#!/bin/sh\nif [ "$*" = +%s ]; then cat "${clock}"; exit 0; fi\nexec /bin/date "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "sleep"), `#!/bin/sh\necho "$*" >> "${sleeps}"\nread -r now < "${clock}"\necho $((now + $1)) > "${clock}"\n`, { mode: 0o755 });
  const reset = () => {
    fs.writeFileSync(clock, `${Math.floor(Date.now() / 1000)}\n`);
    fs.rmSync(sleeps, { force: true });
  };
  reset();
  return {
    dir,
    clock,
    reset,
    // A shell line that moves the clock by `seconds` (a shim's slow try).
    advance: (seconds) => `read -r now < "${clock}"; echo $((now + ${seconds})) > "${clock}"`,
    sleeps: () => (fs.existsSync(sleeps) ? fs.readFileSync(sleeps, "utf8").split("\n").filter(Boolean) : []),
  };
}

// Slack's request signing: 'v0=' + hex(HMAC-SHA256(secret, 'v0:' + ts + ':' + body)).
export function slackSignedHeaders(body, secret, { timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const ts = String(timestamp);
  const signature = "v0=" + crypto.createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
  return { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": signature };
}

const CONVERSATION_READS = new Set(["conversations.info", "conversations.history", "conversations.replies"]);

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

// A loopback Slack Web API: auth.test, users.conversations, conversations.
// info/history/replies and users.info over a world of DMs and channels that
// the probe posts into (post() returns the message ts). Every call is recorded
// ({ at, method, channel }) so a probe can bound the REST cost of a scenario.
// apps.connections.open always fails: a relay probe must never reach it.
export async function bootMockSlackWorld({ userToken, teamId, viewerId, senderId }) {
  const calls = [];
  const world = new Map(); // id -> { id, kind, name, lastRead, messages: [] }
  let tsSecond = Math.floor(Date.now() / 1000);
  let tsMicro = 0;

  function nextTs() {
    const second = Math.floor(Date.now() / 1000);
    if (second > tsSecond) {
      tsSecond = second;
      tsMicro = 0;
    }
    tsMicro += 1;
    return `${tsSecond}.${String(tsMicro).padStart(6, "0")}`;
  }

  function conversation(id, kind = "im") {
    let conv = world.get(id);
    if (!conv) {
      conv = { id, kind, name: kind === "channel" ? id.toLowerCase() : null, lastRead: "1000000000.000000", messages: [] };
      world.set(id, conv);
    }
    return conv;
  }

  function post(id, { text, threadTs = null, kind = "im", ts = nextTs() } = {}) {
    const conv = conversation(id, kind);
    const message = { type: "message", user: senderId, text, ts, ...(threadTs ? { thread_ts: threadTs } : {}) };
    conv.messages.push(message);
    if (threadTs) {
      const root = conv.messages.find((m) => m.ts === threadTs);
      if (root) {
        root.thread_ts = threadTs;
        root.reply_count = (root.reply_count || 0) + 1;
        root.latest_reply = ts;
        root.reply_users = [senderId];
      }
    }
    return ts;
  }

  const visible = (conv) => conv.messages.filter((m) => !m.thread_ts || m.thread_ts === m.ts);
  const shape = (conv) =>
    conv.kind === "im"
      ? { id: conv.id, is_im: true, is_private: true, user: senderId, last_read: conv.lastRead }
      : { id: conv.id, is_channel: true, is_member: true, name: conv.name, last_read: conv.lastRead };

  function answer(method, url, res) {
    if (method === "auth.test") {
      return sendJson(res, {
        ok: true, url: "https://relay-probe.slack.test/", team: "Relay Probe", team_id: teamId,
        user: "Probe Viewer", user_id: viewerId,
      });
    }
    if (method === "users.conversations") {
      return sendJson(res, { ok: true, channels: [...world.values()].map(shape), response_metadata: { next_cursor: "" } });
    }
    if (method === "users.info") {
      const userId = url.searchParams.get("user");
      const name = userId === senderId ? "Relay Sender" : userId === viewerId ? "Probe Viewer" : null;
      if (!name) return sendJson(res, { ok: false, error: "user_not_found" });
      return sendJson(res, {
        ok: true,
        user: { id: userId, name: name.toLowerCase().replaceAll(" ", "-"), profile: { display_name: name, real_name: name } },
      });
    }
    const conv = world.get(url.searchParams.get("channel") || "");
    if (!CONVERSATION_READS.has(method)) return sendJson(res, { ok: false, error: "unknown_method" }, 404);
    if (!conv) return sendJson(res, { ok: false, error: "channel_not_found" });
    if (method === "conversations.info") {
      const latest = visible(conv).at(-1) || null;
      const unread = visible(conv).filter((m) => Number(m.ts) > Number(conv.lastRead)).length;
      return sendJson(res, { ok: true, channel: { ...shape(conv), unread_count_display: unread, latest } });
    }
    if (method === "conversations.history") {
      const oldest = Number(url.searchParams.get("oldest") || 0);
      const limit = Number(url.searchParams.get("limit") || 100);
      const messages = visible(conv).filter((m) => Number(m.ts) > oldest).reverse().slice(0, limit);
      return sendJson(res, { ok: true, messages, has_more: false, response_metadata: { next_cursor: "" } });
    }
    if (method === "conversations.replies") {
      const rootTs = url.searchParams.get("ts");
      const thread = conv.messages.filter((m) => m.ts === rootTs || m.thread_ts === rootTs);
      if (!thread.length) return sendJson(res, { ok: false, error: "thread_not_found" });
      return sendJson(res, { ok: true, messages: thread, has_more: false, response_metadata: { next_cursor: "" } });
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    calls.push({ at: Date.now(), method, channel: url.searchParams.get("channel") });
    if (method === "apps.connections.open") return sendJson(res, { ok: false, error: "not_used_with_the_relay" });
    if (req.headers.authorization !== `Bearer ${userToken}`) return sendJson(res, { ok: false, error: "invalid_auth" });
    return answer(method, url, res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    post,
    conversation,
    count: (method, since = 0) => calls.filter((c) => c.method === method && c.at >= since).length,
    since: (at) => calls.filter((c) => c.at >= at),
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
