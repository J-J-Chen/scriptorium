// scripts/probe-slack-relay-script.mjs — pure probe: scripts/slack-relay.sh's
// argument parsing, its --dry-run paths and its real paths, never a real
// Cloudflare call.
//
// Every external command the script could reach (npx, npm, wrangler, curl,
// openssl, node) is shadowed on PATH by a shim that records the call, HOME is a
// temp dir (no wrangler login to find), CLOUDFLARE_* are removed, and
// SLACK_RELAY_ENV_FILE points at a temp fixture. The dry runs use shims that
// fail: no shim may run and the fixture stays byte-identical. The real paths
// (setup, activate/rotate-token, teardown) use shims that succeed: npx records
// each `wrangler` call (a `secret put` keeps its stdin and a snapshot of the
// env file, to prove the secret lands before the .env.local write) and openssl
// prints a fictional token. No token or secret may ever reach output.
// The relay pair's store (2.8): the temp checkout links this checkout's
// scripts/secrets.mjs and scripts/service-env.mjs, SCRIPTORIUM_STATE_DIR names
// a temp state dir (secrets.json seeded per run), and the script names the
// fixture as the store CLI's only env file. A dry run may read the store: the
// failing node shim runs `secrets.mjs get` and `service-env.mjs --env` and
// nothing else, and `effects` leaves those reads out. The succeeding node shim
// also snapshots `ps` (this probe's processes) at each store call, and no
// token may appear there, in any argv, in any child's env, or in output.
// The script runs from a temp checkout whose cloudflare/slack-relay has no
// node_modules, so its `npm ci` (the npm shim) is due on every real path, whatever
// this checkout has installed: answering No, or mistyping teardown's name, must
// leave it unrun, and y runs it only after the answer.
// The Request URL self-test runs against a curl shim that records each request
// (argv, the headers it reads on stdin, the clock) and answers from a per-run
// plan: a status, "000" (no answer), "slow" (no answer after curl's 10 s) or
// "worker" (the Worker's own check: the v0 signature with ITS secret, then the
// challenge echoed). Its windows run on a fake clock (writeFakeClock: `date`
// and `sleep` shims, only a sleep moves it), so the 5-minute ones take no time
// and every try's timestamp and pause is pinned. node is the real one behind a
// wrapper that records its argv, and every succeeding shim flags a pasted
// secret in its environment: argv, env, request headers and output are checked.
// Run: node scripts/probe-slack-relay-script.mjs
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { writeFakeClock } from "./slack-relay-probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "slack-relay.sh");
const OLD_TOKEN = "oldtoken-fixture-not-a-secret";
const FIXTURE = `OTHER_FLAG=keep\nSLACK_RELAY_URL=wss://relay.example.workers.dev/relay/connect\n# a comment\nSLACK_RELAY_TOKEN=${OLD_TOKEN}\n`;

// What the succeeding openssl shim prints, and a pasted Signing Secret: fictional.
const SHIM_TOKEN = "fictional-relay-token-from-the-openssl-shim-0123456789";
// A relay token already in the store (2.8's store-only installs).
const STORED_TOKEN = "fictional-stored-relay-token-not-a-secret";
const SIGNING = "fictional-signing-secret-from-the-probe";
// What a Worker set up with another secret holds (the 401 case).
const OTHER_SIGNING = "fictional-other-signing-secret-0000";

const tmp = tmpDir("relay-script");
const shimDir = path.join(tmp, "shims");
const okShimDir = path.join(tmp, "ok-shims");
const callLog = path.join(tmp, "calls.log");
const envFile = path.join(tmp, "env.local");
const secretsDir = path.join(tmp, "secrets");
// The relay pair's store: SCRIPTORIUM_STATE_DIR for every run.
const stateDir = path.join(tmp, "state");
const storeFile = path.join(stateDir, "secrets.json");
const psLog = path.join(tmp, "ps.log");
const requestsDir = path.join(tmp, "requests");
const workerSecretFile = path.join(tmp, "worker-secret");
// Present: the logged-in account has no such Worker (`secret list` fails).
const missingWorkerFile = path.join(tmp, "missing-worker");
// The copy the real paths run: its relay dir exists but holds no node_modules.
const checkout = path.join(tmp, "checkout");
fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true });
fs.mkdirSync(path.join(checkout, "cloudflare", "slack-relay"), { recursive: true });
const RUN_SCRIPT = path.join(checkout, "scripts", "slack-relay.sh");
fs.copyFileSync(SCRIPT, RUN_SCRIPT);
// node runs a linked script from its real path, so its imports resolve here.
for (const cli of ["secrets.mjs", "service-env.mjs"]) fs.symlinkSync(path.join(ROOT, "scripts", cli), path.join(checkout, "scripts", cli));
// The store's reads a dry run may make (and `effects` leaves out).
const STORE_READ = /^node \S+\/scripts\/(secrets\.mjs get |service-env\.mjs --env$)/;
fs.mkdirSync(shimDir);
fs.mkdirSync(okShimDir);
fs.mkdirSync(path.join(tmp, "home"));
const clock = writeFakeClock(path.join(tmp, "clock"));
for (const name of ["npx", "npm", "wrangler", "curl", "openssl", "node"]) {
  // The failing node runs the store's reads only.
  const reads = name === "node" ? `case "$1 $2" in */scripts/secrets.mjs\\ get|*/scripts/service-env.mjs\\ --env) exec "${process.execPath}" "$@" ;; esac\n` : "";
  fs.writeFileSync(path.join(shimDir, name), `#!/bin/sh\necho "${name} $*" >> "${callLog}"\n${reads}exit 97\n`, { mode: 0o755 });
  const ok = {
    // npx --no-install wrangler secret put|list <KEY>|--name <worker>: $3 $4 $5.
    npx: `if [ "$3" = secret ] && [ "$4" = put ]; then cat > "${secretsDir}/$5"; cp "${envFile}" "${secretsDir}/$5.env-at-put"; cat "${storeFile}" > "${secretsDir}/$5.store-at-put" 2>/dev/null || true; fi
if [ "$3" = secret ] && [ "$4" = list ] && [ -f "${missingWorkerFile}" ]; then echo "X [ERROR] Worker not found (shim)" >&2; exit 1; fi
exit 0\n`,
    npm: "exit 0\n",
    openssl: `echo "${SHIM_TOKEN}"\n`,
    // At each store call, this probe's processes as ps shows them (argv).
    node: `case "$1" in */scripts/secrets.mjs) ps -ax -o args= | grep -F "${tmp}" >> "${psLog}" ;; esac\nexec "${process.execPath}" "$@"\n`,
    // Request n: argv one per line, the stdin headers and the (fake) clock
    // kept, then the plan's nth answer (its last one repeats): a status with a
    // body, 000 (curl's exit 7: nothing answered), "slow" (exit 28 after 10 s
    // on the clock: curl's --max-time), or "worker": the relay Worker's own
    // check (src/worker.js) with the secret IT holds (workerSecretFile): GET
    // /relay/health 'ok'; a POST signed with that secret, at most 300 s old,
    // gets its challenge back; anything else 401. Shell and /usr/bin/openssl
    // only: a node per try would make the 60-try runs slow.
    curl: String.raw`read -r n < "${requestsDir}/count"
n=$((n + 1))
echo "$n" > "${requestsDir}/count"
at=$(date +%s)
echo "$at" > "${requestsDir}/$n.at"
printf '%s\n' "$@" > "${requestsDir}/$n.args"
ts=0; sig=""
while read -r key value; do
  printf '%s %s\n' "$key" "$value"
  case "$key" in X-Slack-Request-Timestamp:) ts="$value" ;; X-Slack-Signature:) sig="$value" ;; esac
done > "${requestsDir}/$n.headers"
read -r plan < "${requestsDir}/plan"
i=0; IFS=,
for step in $plan; do i=$((i + 1)); [ "$i" -lt "$n" ] || break; done
IFS=" "
body=""; prev=""
for arg in "$@"; do if [ "$prev" = --data-binary ]; then body="$arg"; fi; prev="$arg"; done
case "$step" in
  000) printf '\n000'; exit 7 ;;
  slow) ${clock.advance(10)}; printf '\n000'; exit 28 ;;
  404) printf 'not found\n404'; exit 0 ;;
  worker) ;;
  *) printf 'shim %s\n%s' "$step" "$step"; exit 0 ;;
esac
case "$prev" in
  */relay/health) if [ -z "$body" ]; then printf 'ok\n200'; else printf 'not found\n404'; fi; exit 0 ;;
  */slack/events) ;;
  *) printf 'not found\n404'; exit 0 ;;
esac
read -r secret < "${workerSecretFile}"
for mac in $(printf '%s' "v0:$ts:$body" | /usr/bin/openssl dgst -sha256 -hmac "$secret"); do :; done
age=$((at - ts))
if [ "$sig" != "v0=$mac" ] || [ "$age" -gt 300 ] || [ "$age" -lt -300 ]; then printf 'invalid signature\n401'; exit 0; fi
printf '%s' "$body" | sed 's/.*"challenge":"\([^"]*\)".*/{"challenge":"\1"}/'
printf '\n200'
`,
  }[name] ?? "exit 97\n";
  // Each call is logged on one line (argv only); a pasted secret in the shim's
  // environment is logged as ENV-LEAK.
  const leak = `case "$(export -p)" in *'${SIGNING}'*|*'${OTHER_SIGNING}'*|*'${SHIM_TOKEN}'*|*'${STORED_TOKEN}'*|*'${OLD_TOKEN}'*) echo "ENV-LEAK ${name}" >> "${callLog}" ;; esac\n`;
  const log = name === "node" ? `printf '%s' "${name} $*" | tr '\\n' ' ' >> "${callLog}"\necho >> "${callLog}"\n` : `echo "${name} $*" >> "${callLog}"\n`;
  fs.writeFileSync(path.join(okShimDir, name), `#!/bin/sh\n${log}${leak}${ok}`, { mode: 0o755 });
}

// The requests the curl shim saw. sigOk: signed with `pasted` as Slack signs,
// with a timestamp within Slack's 300 s of the (fake) clock the try ran at;
// fresh: that timestamp IS the try's moment. raw: argv and headers as sent.
function readRequests(pasted) {
  const count = Number(fs.readFileSync(path.join(requestsDir, "count"), "utf8"));
  return Array.from({ length: count }, (_, i) => {
    const argsText = fs.readFileSync(path.join(requestsDir, `${i + 1}.args`), "utf8");
    const headersText = fs.readFileSync(path.join(requestsDir, `${i + 1}.headers`), "utf8");
    const sentAt = Number(fs.readFileSync(path.join(requestsDir, `${i + 1}.at`), "utf8"));
    const args = argsText.split("\n").slice(0, -1);
    const headers = {};
    for (const line of headersText.split("\n")) {
      const at = line.indexOf(":");
      if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
    const at = args.indexOf("--data-binary");
    const body = at >= 0 ? args[at + 1] : null;
    let parsed = null;
    try {
      parsed = body === null ? null : JSON.parse(body);
    } catch {
      /* not JSON */
    }
    const ts = headers["x-slack-request-timestamp"] || "";
    const want = `v0=${crypto.createHmac("sha256", pasted).update(`v0:${ts}:${body}`).digest("hex")}`;
    const url = new URL(args.at(-1));
    return {
      method: body === null ? "GET" : "POST",
      url: url.href,
      path: url.pathname,
      type: parsed?.type,
      challenge: parsed?.challenge,
      at: sentAt,
      sigOk: headers["x-slack-signature"] === want && Math.abs(sentAt - Number(ts)) <= 300,
      fresh: Number(ts) === sentAt,
      raw: `${argsText}${headersText}`,
    };
  });
}

// stored: the relay pair secrets.json holds before the run ({url, token,
// version}: version 99 is a newer file the store refuses to write);
// linkTo: the env file is a symlink to this file, mode 0640.
function run(args, { env = {}, fixture = FIXTURE, input = "y\ny\n", shims = shimDir, curlPlan = "worker", workerSecret = SIGNING, pasted = SIGNING,
  missingWorker = false, bashFlags = [], stored = null, linkTo = null } = {}) {
  fs.rmSync(envFile, { force: true });
  if (linkTo) {
    fs.writeFileSync(linkTo, fixture, { mode: 0o640 });
    fs.chmodSync(linkTo, 0o640);
    fs.symlinkSync(linkTo, envFile);
  } else {
    fs.writeFileSync(envFile, fixture);
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir);
  if (stored) {
    const entry = (value) => ({ value, setAt: "2026-10-01T00:00:00.000Z", source: "cli" });
    const secrets = {};
    if (stored.url) secrets["slack.relayUrl"] = entry(stored.url);
    if (stored.token) secrets["slack.relayToken"] = entry(stored.token);
    fs.writeFileSync(storeFile, `${JSON.stringify({ version: stored.version ?? 1, secrets }, null, 2)}\n`, { mode: 0o600 });
  }
  const storeBefore = fs.existsSync(storeFile) ? fs.readFileSync(storeFile, "utf8") : null;
  fs.rmSync(psLog, { force: true });
  fs.rmSync(callLog, { force: true });
  fs.rmSync(secretsDir, { recursive: true, force: true });
  fs.mkdirSync(secretsDir);
  fs.rmSync(requestsDir, { recursive: true, force: true });
  fs.mkdirSync(requestsDir);
  fs.writeFileSync(path.join(requestsDir, "count"), "0\n");
  fs.writeFileSync(path.join(requestsDir, "plan"), `${curlPlan}\n`);
  fs.writeFileSync(workerSecretFile, workerSecret);
  if (missingWorker) fs.writeFileSync(missingWorkerFile, "");
  else fs.rmSync(missingWorkerFile, { force: true });
  clock.reset();
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (/^(CLOUDFLARE_|CF_|SLACK_RELAY_|(SCRIPTORIUM|REPORT_VIEWER)_(STATE_DIR|ENV_FILES|SERVICE_LABEL)$)/.test(key)) delete childEnv[key];
  }
  Object.assign(childEnv, {
    PATH: `${shims}:${clock.dir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: path.join(tmp, "home"),
    SLACK_RELAY_ENV_FILE: envFile,
    SCRIPTORIUM_STATE_DIR: stateDir,
    ...env,
  });
  const result = spawnSync("bash", [...bashFlags, RUN_SCRIPT, ...args], { env: childEnv, input, encoding: "utf8", timeout: 20000 });
  const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8").trim() : "";
  const secret = (key, suffix = "") => {
    const file = path.join(secretsDir, `${key}${suffix}`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  const envAfter = fs.readFileSync(envFile, "utf8");
  let storeAfter = null;
  try {
    storeAfter = JSON.parse(fs.readFileSync(storeFile, "utf8")).secrets ?? {};
  } catch {
    /* none written */
  }
  return {
    status: result.status,
    out: `${result.stdout}${result.stderr}`,
    calls,
    // The calls that could change something: every call but the store's reads.
    effects: calls.split("\n").filter((line) => line && !STORE_READ.test(line)).join("\n"),
    // The store CLI's calls, as "<command> [--check] <keys>" (--state-dir and
    // --update-existing-env-line checked apart: storeFlagsOk).
    store: calls.split("\n").filter((line) => /^node \S+\/scripts\/secrets\.mjs /.test(line)).map((line) => line.split(" ").slice(2)),
    // The relay pair secrets.json holds after the run (value or null).
    stored: { url: storeAfter?.["slack.relayUrl"]?.value ?? null, token: storeAfter?.["slack.relayToken"]?.value ?? null },
    storeUnchanged: (fs.existsSync(storeFile) ? fs.readFileSync(storeFile, "utf8") : null) === storeBefore,
    ps: fs.existsSync(psLog) ? fs.readFileSync(psLog, "utf8") : "",
    envMode: fs.statSync(envFile).mode & 0o777,
    envIsLink: fs.lstatSync(envFile).isSymbolicLink(),
    // The wrangler/openssl calls in order (`npm ci`, due on every real path here,
    // is in `calls`; the self-test's node and curl calls are in `requests`).
    steps: calls.split("\n").filter((line) => /^(npx|openssl) /.test(line)),
    requests: readRequests(pasted),
    // The self-test's pauses (the fake clock's sleep calls, in seconds).
    sleeps: clock.sleeps(),
    secret,
    envAfter,
    envUnchanged: envAfter === fixture,
  };
}

function clean(result) {
  return result.effects === "" && result.sleeps.length === 0 && result.envUnchanged && result.storeUnchanged && !result.out.includes(OLD_TOKEN);
}

// No token or secret in the output, the old one included.
function quiet(result) {
  return ![OLD_TOKEN, SHIM_TOKEN, STORED_TOKEN, SIGNING, OTHER_SIGNING].some((secret) => result.out.includes(secret));
}

// The store CLI's calls in order, one "<command> <args>" string each, the
// trailing --update-existing-env-line <fixture> and --state-dir <dir> dropped
// (storeFlagsOk checks them).
const storeSteps = (r) => r.store.map((argv) => argv.join(" ").replace(` --update-existing-env-line ${envFile}`, "").replace(` --state-dir ${stateDir}`, ""));
// Every write names the fixture's lines and the temp state dir; a read, the dir.
const storeFlagsOk = (r) => r.store.every((argv) => argv.join(" ").endsWith(` --state-dir ${stateDir}`)
  && (argv[0] === "get" || argv.join(" ").includes(` --update-existing-env-line ${envFile} `)));

// Every self-test try was a url_verification POST to /slack/events, signed
// with the pasted secret as Slack signs it.
// with the pasted secret as Slack signs it, timestamped at that try (fresh).
const posts = (r) => r.requests.filter((q) => q.method === "POST");
const signedRight = (r) => posts(r).length > 0 && posts(r).every((q) => q.path === "/slack/events" && q.type === "url_verification" && q.sigOk && q.fresh);
// The "still trying after N s" progress lines' N.
const progress = (r) => [...r.out.matchAll(/still trying after (\d+) s/g)].map((m) => Number(m[1]));

const wrangler = (...args) => `npx --no-install wrangler ${args.join(" ")}`;

const RELAY_URL = "wss://relay.example.workers.dev/relay/connect";
// The store's writes (set, set --check, unset) in order, its reads left out.
const writes = (r) => storeSteps(r).filter((step) => !step.startsWith("get "));
// The Worker's RELAY_TOKEN put comes after every store preflight (set --check)
// and before every store write.
function putBetween(r) {
  const lines = r.calls.split("\n");
  const put = lines.findIndex((line) => line.startsWith(wrangler("secret put RELAY_TOKEN")));
  const sets = lines.map((line, i) => [line, i]).filter(([line]) => /\/scripts\/secrets\.mjs set /.test(line));
  return put >= 0 && sets.length > 0 && sets.every(([line, i]) => (/ --check /.test(line) ? i < put : i > put));
}

try {
  const syntax = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  check("bash -n: the script parses", syntax.status === 0, syntax.stderr);

  const help = run(["--help"]);
  check("--help: exit 0, every command and --dry-run, and nothing past the usage block",
    help.status === 0 && ["setup", "signing-secret", "activate", "rotate-token", "status", "teardown", "--dry-run"].every((w) => help.out.includes(w)) && !help.out.includes("set -euo"),
    help.out);

  const usageErrors = [
    [[], "missing command"],
    [["deploy"], "unknown command"],
    [["setup", "--bogus"], "unknown option"],
    [["setup", "--name"], "--name needs a value"],
    [["setup", "--url"], "--url needs a value"],
    [["setup", "--name", "Bad_Name"], "invalid worker name"],
    [["setup", "--name", "-leading"], "invalid worker name"],
    [["setup", "--name", "a".repeat(64)], "invalid worker name"],
    [["setup", "--url", "http://relay.example.workers.dev"], "--url must be https"],
    [["setup", "--url", "https://relay.example.workers.dev/slack/events"], "--url must be https"],
    // A loopback http:// URL (a local wrangler dev) is for signing-secret's self-test only.
    [["setup", "--url", "http://127.0.0.1:8787"], "--url must be https"],
    [["activate", "--url", "http://localhost:8787"], "--url must be https"],
    [["signing-secret", "--url", "http://relay.example.workers.dev"], "--url must be https"],
    [["signing-secret", "--url", "http://127.0.0.1.example.workers.dev"], "--url must be https"],
    [["setup", "status"], "unexpected argument"],
    [["activate", "--name", "relay-test", "--url", "https://relay.example.workers.dev"], "is not Worker 'relay-test'"],
    [["teardown", "--url", "https://relay.example.workers.dev"], "is not Worker 'slack-events-relay'"],
  ];
  for (const [args, message] of usageErrors) {
    const r = run(args);
    check(`usage error: [${args.join(" ") || "no args"}] -> exit 2 (${message})`, r.status === 2 && r.out.includes(message) && clean(r), r.out.split("\n")[0]);
  }

  const setup = run(["setup", "--dry-run", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev/"]);
  check("setup --dry-run: exit 0, runs nothing, leaves .env.local alone, never shows a token", setup.status === 0 && clean(setup), setup.calls || setup.out);
  const steps = [
    "wrangler whoami",
    "wrangler deploy --name relay-test",
    "The Slack Request URL is printed after the self-test below and ends in /slack/events.",
    "wrangler secret put SLACK_SIGNING_SECRET --name relay-test (value on stdin, not shown)",
    "self-test: POST https://relay-test.example.workers.dev/slack/events a url_verification signed with it",
    "nothing entered: GET https://relay-test.example.workers.dev/relay/health until 'ok' instead",
    "Slack Request URL:  https://relay-test.example.workers.dev/slack/events",
    "Socket Mode: turn it OFF",
    "Activate the laptop now? On y:",
    "wrangler secret put RELAY_TOKEN --name relay-test (value on stdin, not shown)",
    "SLACK_RELAY_URL=wss://relay-test.example.workers.dev/relay/connect and SLACK_RELAY_TOKEN=<new token, not shown>",
    "scripts/server.sh restart",
  ];
  const missing = steps.filter((s) => !setup.out.includes(s));
  check("setup --dry-run prints every step: whoami, deploy, the Signing Secret, its self-test, Request URL, Slack steps, then activate's", missing.length === 0, missing.join(" | "));
  const order = steps.map((s) => setup.out.indexOf(s));
  check("setup order: deploy, the where-is-the-URL note, the Signing Secret and its self-test, the Request URL and Slack steps, and only then RELAY_TOKEN and .env.local",
    order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), JSON.stringify(order));
  check("setup prints the plan note (rows written per event, Workers Paid)",
    /Plan: ~4 rows written per relayed event; Workers Free's 100,000 rows\/day .*Workers Paid/.test(setup.out), setup.out);
  check("setup --dry-run counts the .env.local lines activate would rewrite in place (never one added)",
    setup.out.includes("the 2 SLACK_RELAY_* line(s)") && setup.out.includes("are rewritten in place (they win over the store; none is added)"), setup.out);
  check("setup --dry-run lists the wrangler install once (activate's dry run, called from setup, does not repeat it)",
    (setup.out.match(/npm ci/g) ?? []).length === 1, String((setup.out.match(/npm ci/g) ?? []).length));
  check("setup --dry-run: no second account check before its secret put (the deploy just chose the account)",
    !setup.out.includes("wrangler secret list") && (setup.out.match(/wrangler whoami/g) || []).length === 1, setup.out);

  const defaults = run(["--dry-run", "setup"]);
  check("--dry-run before the command works; default name slack-events-relay; placeholder host without --url",
    defaults.status === 0 && clean(defaults) && defaults.out.includes("wrangler deploy --name slack-events-relay")
      && defaults.out.includes("https://slack-events-relay.<your-workers-subdomain>.workers.dev/slack/events"));

  const shellAuth = run(["setup", "--dry-run"], { env: { CLOUDFLARE_API_TOKEN: "cf-token-fixture", CLOUDFLARE_ACCOUNT_ID: "acct-fixture" } });
  check("CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID are used from the shell and never echoed",
    shellAuth.status === 0 && clean(shellAuth) && shellAuth.out.includes("CLOUDFLARE_API_TOKEN from your shell")
      && shellAuth.out.includes("CLOUDFLARE_ACCOUNT_ID from your shell") && !/cf-token-fixture|acct-fixture/.test(shellAuth.out));

  const status = run(["status", "--dry-run"]);
  check("status --dry-run: the health URL from SLACK_RELAY_URL, bearer not shown",
    status.status === 0 && clean(status) && status.out.includes("GET https://relay.example.workers.dev/relay/health with the bearer token"));
  const quoted = run(["status", "--dry-run"], { fixture: `SLACK_RELAY_URL="ws://127.0.0.1:8787/relay/connect?x=1"\nSLACK_RELAY_URL=wss://ignored.example.workers.dev/relay/connect\n` });
  check("status reads the FIRST line (config.js order), strips quotes and the query, maps ws:// to http://",
    quoted.status === 0 && quoted.out.includes("GET http://127.0.0.1:8787/relay/health ") && !quoted.out.includes("ignored"), quoted.out);
  // config.js's comment rule (phase 0 increment 0.13), through file_value itself:
  // the function cut from the script, run by bash on a one-line env file.
  const fileValueFn = fs.readFileSync(SCRIPT, "utf8").match(/^file_value\(\) \{\n[\s\S]*?\n\}\n/m)?.[0] ?? "";
  for (const [line, want] of [
    ["SLACK_RELAY_URL=   # the relay URL", ""],
    ["SLACK_RELAY_URL=a #b", "a"],
    ["SLACK_RELAY_URL=a#b", "a#b"],
    ['SLACK_RELAY_URL="a #b"', "a #b"],
    ['SLACK_RELAY_URL="a #b"   # note', "a #b"],
  ]) {
    fs.writeFileSync(envFile, `${line}\n`);
    const got = spawnSync("bash", ["-c", `${fileValueFn}\nfile_value SLACK_RELAY_URL`],
      { env: { PATH: "/usr/bin:/bin", ENV_FILE: envFile }, encoding: "utf8" });
    check(`file_value: ${line} reads as ${JSON.stringify(want)}`,
      Boolean(fileValueFn) && got.status === 0 && got.stdout === want, JSON.stringify(got.stdout ?? got.error?.message));
  }
  const commented = run(["status", "--dry-run"],
    { fixture: "SLACK_RELAY_URL=wss://relay.example.workers.dev/relay/connect   # comment-fixture\n" });
  check("status cuts an inline # comment off SLACK_RELAY_URL",
    commented.status === 0 && commented.out.includes("GET https://relay.example.workers.dev/relay/health ")
      && !commented.out.includes("comment-fixture"), commented.out);
  const shellToken = "stale-shell-token-fixture";
  const staleShell = run(["status", "--dry-run"], {
    env: { SLACK_RELAY_URL: "wss://shell.example.workers.dev/relay/connect", SLACK_RELAY_TOKEN: shellToken },
  });
  check("status uses .env.local over a stale shell pair, warns for each key and shows neither shell value",
    staleShell.status === 0 && staleShell.out.includes("GET https://relay.example.workers.dev/relay/health")
      && staleShell.out.includes("your shell's SLACK_RELAY_URL differs") && staleShell.out.includes("your shell's SLACK_RELAY_TOKEN differs")
      && !staleShell.out.includes("shell.example") && !staleShell.out.includes(shellToken) && clean(staleShell), staleShell.out);
  const sameShell = run(["status", "--dry-run"], { env: { SLACK_RELAY_URL: "wss://relay.example.workers.dev/relay/connect" } });
  check("a shell value equal to the file's is not warned about", sameShell.status === 0 && !sameShell.out.includes("differs"));
  const shellOnly = run(["status", "--dry-run"], {
    fixture: "OTHER_FLAG=keep\n", env: { SLACK_RELAY_URL: "wss://shell.example.workers.dev/relay/connect", SLACK_RELAY_TOKEN: shellToken },
  });
  check("with nothing in .env.local, status falls back to the shell's pair and says so",
    shellOnly.status === 0 && shellOnly.out.includes("GET https://shell.example.workers.dev/relay/health")
      && shellOnly.out.includes("SLACK_RELAY_URL is not in") && !shellOnly.out.includes(shellToken), shellOnly.out);
  const noUrl = run(["status"], { fixture: "OTHER_FLAG=keep\n" });
  check("status without SLACK_RELAY_URL: exit 1, no network", noUrl.status === 1 && noUrl.out.includes("SLACK_RELAY_URL is not set") && noUrl.effects === "");
  // The server's rule: the bearer never crosses a network in the clear.
  for (const url of ["ws://relay.example.workers.dev/relay/connect", "http://relay.example.workers.dev/relay/connect", "ws://127.0.0.1.example.workers.dev/relay/connect"]) {
    const plain = run(["status"], { fixture: `SLACK_RELAY_URL=${url}\nSLACK_RELAY_TOKEN=${OLD_TOKEN}\n` });
    check(`status refuses ${url.replace("/relay/connect", "")} before any request: exit 1, no curl, no token`,
      plain.status === 1 && plain.out.includes("in the clear") && plain.effects === "" && !plain.out.includes(OLD_TOKEN), plain.out);
  }
  for (const [url, bad] of [["ftp://relay.example.workers.dev/relay/connect", "not a wss:// URL"], ["relay.example.workers.dev/relay/connect", "not a wss:// URL"],
    ["wss://user:pw@relay.example.workers.dev/relay/connect", "must not carry credentials"], ["ws://evil.example@127.0.0.1/relay/connect", "must not carry credentials"]]) {
    const odd = run(["status"], { fixture: `SLACK_RELAY_URL=${url}\nSLACK_RELAY_TOKEN=${OLD_TOKEN}\n` });
    check(`status refuses ${url.replace("/relay/connect", "")} (${bad})`, odd.status === 1 && odd.out.includes(bad) && odd.effects === "", odd.out);
  }
  const loopbacks = ["ws://localhost:8787/relay/connect", "ws://[::1]:8787/relay/connect", "ws://LOCALHOST:8787/relay/connect", "http://127.0.0.1:8787/relay/connect"]
    .map((url) => run(["status", "--dry-run"], { fixture: `SLACK_RELAY_URL=${url}\nSLACK_RELAY_TOKEN=${OLD_TOKEN}\n` }));
  check("plain ws:// / http:// is fine to a loopback relay (localhost, [::1], 127.0.0.1)",
    loopbacks.every((r) => r.status === 0 && r.out.includes("/relay/health with the bearer token") && clean(r)), loopbacks.map((r) => r.out.split("\n")[0]).join(" | "));

  const drySecret = run(["signing-secret", "--dry-run", "--name", "relay"]);
  const secretSteps = [
    "Worker URL: https://relay.example.workers.dev (from",
    "ask for the Slack app's Signing Secret (hidden input; Enter alone explains and asks again, hidden;",
    "wrangler whoami (the account the secret goes to), then ask to continue",
    "wrangler secret list --name relay (stop unless the Worker is on that account",
    "wrangler secret put SLACK_SIGNING_SECRET --name relay (value on stdin, not shown)",
    "self-test: POST https://relay.example.workers.dev/slack/events a url_verification signed with it",
    "Slack Request URL:  https://relay.example.workers.dev/slack/events",
  ];
  const secretOrder = secretSteps.map((s) => drySecret.out.indexOf(s));
  check("signing-secret --dry-run: the Worker URL from .env.local, the hidden prompt, then whoami + ask + the Worker must exist there, secret put on stdin, the signed self-test, the Request URL; no deploy, runs nothing",
    drySecret.status === 0 && clean(drySecret) && secretOrder.every((at, i) => at >= 0 && (i === 0 || at > secretOrder[i - 1])) && !drySecret.out.includes("deploy"),
    JSON.stringify(secretOrder));
  const dryAsk = run(["signing-secret", "--dry-run"], { fixture: "OTHER_FLAG=keep\n" });
  check("signing-secret --dry-run without --url or a relay in .env.local: asks for the Worker URL",
    dryAsk.status === 0 && clean(dryAsk) && dryAsk.out.includes("ask for the Worker's URL") && dryAsk.out.includes("https://slack-events-relay.<your-workers-subdomain>.workers.dev/slack/events"), dryAsk.out);
  // A custom domain fits any Worker name, so only the https-origin rule stops a
  // host with credentials in it (status refuses it the same way).
  const dryUserinfo = run(["signing-secret", "--dry-run", "--name", "relay"], { fixture: "SLACK_RELAY_URL=wss://user:pw@relay.example.com/relay/connect\n" });
  check("signing-secret never takes an .env.local host that carries credentials: asks for the URL instead, never shows it",
    dryUserinfo.status === 0 && clean(dryUserinfo) && dryUserinfo.out.includes("ask for the Worker's URL") && !dryUserinfo.out.includes("user:pw"), dryUserinfo.out);

  for (const command of ["activate", "rotate-token"]) {
    const dryActivate = run([command, "--dry-run", "--name", "relay"]);
    check(`${command} --dry-run: asks, new RELAY_TOKEN via stdin, .env.local lines for the existing host, restart advice`,
      dryActivate.status === 0 && clean(dryActivate) && dryActivate.out.includes("ask to continue; on No nothing changes")
        && dryActivate.out.includes("wrangler secret put RELAY_TOKEN --name relay (value on stdin")
        && dryActivate.out.includes("SLACK_RELAY_URL=wss://relay.example.workers.dev/relay/connect and SLACK_RELAY_TOKEN=<new token, not shown>")
        && dryActivate.out.includes("scripts/server.sh restart"), dryActivate.out);
  }
  const notThisWorker = run(["activate", "--dry-run"]);
  check("activate refuses a workers.dev SLACK_RELAY_URL named after another Worker (relay.* vs slack-events-relay)",
    notThisWorker.status === 1 && notThisWorker.out.includes("is not Worker 'slack-events-relay'") && clean(notThisWorker), notThisWorker.out);
  const activateNoUrl = run(["rotate-token", "--dry-run"], { fixture: "OTHER_FLAG=keep\n" });
  check("activate/rotate-token without SLACK_RELAY_URL or --url: exit 1", activateNoUrl.status === 1 && activateNoUrl.out.includes("pass --url"));
  const activateLoopback = run(["activate", "--dry-run"], { fixture: "SLACK_RELAY_URL=ws://127.0.0.1:8787/relay/connect\n" });
  check("activate takes only a wss:// SLACK_RELAY_URL from the file", activateLoopback.status === 1 && activateLoopback.out.includes("pass --url"));

  const teardown = run(["teardown", "--dry-run", "--name", "relay"]);
  check("teardown --dry-run: typed-name confirmation, wrangler delete, offer to drop the 2 env lines that point at it",
    teardown.status === 0 && clean(teardown) && teardown.out.includes("type 'relay' to confirm")
      && teardown.out.includes("wrangler delete --name relay") && teardown.out.includes("remove the relay pair pointing to relay.example.workers.dev")
      && teardown.out.includes("scripts/secrets.mjs unset slack.relayUrl slack.relayToken") && teardown.out.includes("the 2 SLACK_RELAY_* line(s)")
      && teardown.out.includes("Rollback: first remove the relay pair") && teardown.out.includes("scripts/secrets.mjs unset --check), before the delete"), teardown.out);
  const teardownOther = run(["teardown", "--dry-run", "--name", "relay-test"]);
  check("teardown --dry-run of another Worker leaves .env.local alone",
    teardownOther.status === 0 && clean(teardownOther) && teardownOther.out.includes("leave") && teardownOther.out.includes("is not this Worker's"), teardownOther.out);

  // ---- real paths, with shims that succeed (nothing leaves this machine) ----
  const realRuns = [];
  const real = (args, opts) => {
    const r = run(args, { shims: okShimDir, ...opts });
    realRuns.push(r);
    return r;
  };

  const setupNo = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"], { input: `y\n${SIGNING}\nn\n` });
  check("setup, Slack not switched yet (N): deploys and sets ONLY the Signing Secret; no token, .env.local untouched",
    setupNo.status === 0 && setupNo.envUnchanged && quiet(setupNo) && setupNo.secret("RELAY_TOKEN") === null
      && JSON.stringify(setupNo.steps) === JSON.stringify([wrangler("whoami"), wrangler("deploy --name relay-test"), wrangler("secret put SLACK_SIGNING_SECRET --name relay-test")]),
    JSON.stringify(setupNo.steps));
  check("...the Signing Secret travels on stdin, and N prints the activate command for this Worker and host",
    setupNo.secret("SLACK_SIGNING_SECRET") === SIGNING && setupNo.out.includes("Nothing written")
      && setupNo.out.includes("scripts/slack-relay.sh activate --name relay-test --url https://relay-test.example.workers.dev")
      && !setupNo.out.includes("server.sh restart"), setupNo.out);
  check("setup's self-test: ONE url_verification POST to <url>/slack/events, signed with the pasted secret as Slack signs it",
    setupNo.requests.length === 1 && signedRight(setupNo) && setupNo.requests[0].url === "https://relay-test.example.workers.dev/slack/events",
    JSON.stringify(setupNo.requests));
  const noteAt = setupNo.out.indexOf("printed after the self-test below and ends in /slack/events");
  const verifiedAt = setupNo.out.indexOf("Verified: https://relay-test.example.workers.dev/slack/events echoed a challenge");
  const urlAt = setupNo.out.indexOf("Slack Request URL:  https://relay-test.example.workers.dev/slack/events");
  check("...the deploy note, then the verdict, and only then the Request URL and the Slack steps",
    noteAt >= 0 && noteAt < verifiedAt && verifiedAt < urlAt && urlAt < setupNo.out.indexOf("Socket Mode: turn it OFF"), JSON.stringify([noteAt, verifiedAt, urlAt]));
  check("...the verdict says what it proves (the pasted secret, not that it is the Signing Secret: Client Secret? Verification Token?) and how to redo it",
    setupNo.out.includes("not that it is the app's Signing Secret") && setupNo.out.includes("Client Secret or the Verification Token")
      && setupNo.out.includes("signing-secret --name relay-test --url https://relay-test.example.workers.dev")
      && setupNo.out.includes("a Signing Secret is 32 hex characters and this is not"), setupNo.out);

  const setupYes = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"], { input: "y\n\n\ny\n" });
  // Rewritten in place: same lines, same order.
  const activated = `OTHER_FLAG=keep\nSLACK_RELAY_URL=wss://relay-test.example.workers.dev/relay/connect\n# a comment\nSLACK_RELAY_TOKEN=${SHIM_TOKEN}\n`;
  check("setup, Slack Verified (y): Enter twice keeps the Signing Secret, then activate runs inline: token, secret put, .env.local",
    setupYes.status === 0 && quiet(setupYes) && setupYes.secret("SLACK_SIGNING_SECRET") === null
      && JSON.stringify(setupYes.steps) === JSON.stringify([wrangler("whoami"), wrangler("deploy --name relay-test"), "openssl rand -hex 32", wrangler("secret put RELAY_TOKEN --name relay-test")]),
    JSON.stringify(setupYes.steps));
  check("...Enter alone: says a secret-less Worker answers Slack 401 and asks again, HIDDEN (no visible y/N); Enter again: only GETs /relay/health (nothing to sign)",
    setupYes.out.includes("A Worker that never had one answers every Slack request with 401") && setupYes.out.includes("Paste it (input hidden; Enter again keeps the Worker's current one)")
      && !setupYes.out.includes("Paste it now?") && setupYes.requests.length === 1 && setupYes.requests[0].method === "GET"
      && setupYes.requests[0].url === "https://relay-test.example.workers.dev/relay/health"
      && setupYes.out.includes("Reachable (https://relay-test.example.workers.dev/relay/health: ok), but not self-tested"), setupYes.out);
  check("...the token reaches the Worker on stdin BEFORE the store and .env.local change, which then both hold it (other lines kept)",
    setupYes.secret("RELAY_TOKEN") === SHIM_TOKEN && setupYes.secret("RELAY_TOKEN", ".env-at-put") === FIXTURE && setupYes.envAfter === activated
      && !setupYes.secret("RELAY_TOKEN", ".store-at-put")?.includes(SHIM_TOKEN)
      && setupYes.stored.url === "wss://relay-test.example.workers.dev/relay/connect" && setupYes.stored.token === SHIM_TOKEN
      && setupYes.out.includes("scripts/server.sh restart"), setupYes.envAfter);
  check("setup's store calls (its activate): set --check of both keys before the put, then set slack.relayUrl and slack.relayToken, all on the fixture's lines",
    JSON.stringify(writes(setupYes)) === JSON.stringify(["set slack.relayUrl --check", "set slack.relayToken --check", "set slack.relayUrl", "set slack.relayToken"])
      && storeFlagsOk(setupYes) && putBetween(setupYes), JSON.stringify(storeSteps(setupYes)));

  // ---- the self-test's other answers ----
  // The incident's path: Enter at the hidden prompt, then the secret pasted at
  // the next prompt. That prompt is hidden too, and its answer IS the secret.
  const reprompt = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"], { input: `y\n\n  ${SIGNING}\t\nn\n` });
  check("Enter alone, then the secret pasted at the (hidden) re-ask: that answer (blanks trimmed) is set and self-tested",
    reprompt.status === 0 && reprompt.secret("SLACK_SIGNING_SECRET") === SIGNING && signedRight(reprompt) && reprompt.out.includes("Verified:")
      && quiet(reprompt), reprompt.out);
  const ynAnswer = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"], { input: "y\n\nn\n\nn\n" });
  check("...a y/n-sized answer at a secret prompt is never set (it would pass its own self-test): says so, Enter then keeps the Worker's",
    ynAnswer.status === 0 && ynAnswer.secret("SLACK_SIGNING_SECRET") === null && ynAnswer.out.includes("too short for a Signing Secret")
      && ynAnswer.requests.length === 1 && ynAnswer.requests[0].path === "/relay/health", ynAnswer.out);
  const goingLive = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"],
    { input: `y\n${SIGNING}\nn\n`, curlPlan: "000,404,404,404,worker" });
  check("a brand-new Worker (no answer, then 404 x3, then live): tries 5 s apart, each freshly timestamped and signed, a progress line at 15 s, then Verified",
    goingLive.status === 0 && goingLive.requests.length === 5 && signedRight(goingLive) && new Set(posts(goingLive).map((q) => q.challenge)).size === 5
      && JSON.stringify(goingLive.sleeps) === JSON.stringify(["5", "5", "5", "5"]) && JSON.stringify(progress(goingLive)) === "[15]"
      && /still trying after 15 s: HTTP 404 'not found'/.test(goingLive.out) && goingLive.out.includes("Verified:") && quiet(goingLive),
    `${JSON.stringify(goingLive.sleeps)} ${goingLive.out}`);
  check("...a first-try pass never pauses", setupNo.sleeps.length === 0 && reprompt.sleeps.length === 0, JSON.stringify(setupNo.sleeps));
  const serverErrors = real(["signing-secret", "--url", "http://127.0.0.1:8787"], { input: `${SIGNING}\n`, curlPlan: "503,502,worker" });
  check("5xx while the Worker settles is retried too (503, 502, then live -> Verified)",
    serverErrors.status === 0 && serverErrors.requests.length === 3 && signedRight(serverErrors) && serverErrors.out.includes("Verified:"), serverErrors.out);
  const secretLag = real(["signing-secret", "--name", "relay"], { input: `${SIGNING}\ny\n`, curlPlan: "401,401,worker" });
  check("signing-secret (Worker URL from .env.local): no deploy; whoami, ask, the Worker must exist, then the secret on stdin; a new secret's 401s retried until it takes",
    secretLag.status === 0 && JSON.stringify(secretLag.steps) === JSON.stringify([wrangler("whoami"), wrangler("secret list --name relay"), wrangler("secret put SLACK_SIGNING_SECRET --name relay")])
      && secretLag.secret("SLACK_SIGNING_SECRET") === SIGNING && secretLag.requests.length === 3 && signedRight(secretLag)
      && secretLag.out.includes("Verified: https://relay.example.workers.dev/slack/events") && secretLag.out.includes("Socket Mode: turn it OFF")
      && !secretLag.out.includes("Once Slack shows Verified") && secretLag.envUnchanged && quiet(secretLag), secretLag.out);
  check("...the URL came from .env.local: it names the host and warns about a same-named Worker on another account before asking",
    secretLag.out.includes("the self-test then POSTs to https://relay.example.workers.dev (from") && secretLag.out.includes("not a same-named Worker on another account")
      && secretLag.out.includes("Set the Signing Secret on 'relay' of this account?"), secretLag.out);
  // An account move: .env.local still names the old account's relay while
  // wrangler is logged into the new one.
  const movedNo = real(["signing-secret", "--name", "relay"], { input: `${SIGNING}\nn\n` });
  check("...answered N (that host is another account's): exit 1, only whoami ran, nothing set, nothing sent",
    movedNo.status === 1 && JSON.stringify(movedNo.steps) === JSON.stringify([wrangler("whoami")]) && movedNo.secret("SLACK_SIGNING_SECRET") === null
      && movedNo.requests.length === 0 && movedNo.out.includes("aborted; the Signing Secret was not set") && quiet(movedNo), movedNo.out);
  // The account question follows the hidden prompt: a second paste there is
  // read hidden too, never shown, and is a No.
  const pastedTwice = real(["signing-secret", "--name", "relay"], { input: `${SIGNING}\n${SIGNING}\n` });
  check("...the secret pasted again at the account question: not shown, a No (exit 1, nothing set)",
    pastedTwice.status === 1 && pastedTwice.out.includes("(not shown: not a y/n answer)") && pastedTwice.secret("SLACK_SIGNING_SECRET") === null
      && quiet(pastedTwice), pastedTwice.out);
  const noWorker = real(["signing-secret", "--name", "relay", "--url", "https://relay.example.workers.dev"], { input: `${SIGNING}\ny\n`, missingWorker: true });
  check("signing-secret on an account without the Worker: stops at `secret list`, never `secret put` (it would create a draft Worker)",
    noWorker.status === 1 && JSON.stringify(noWorker.steps) === JSON.stringify([wrangler("whoami"), wrangler("secret list --name relay")])
      && noWorker.secret("SLACK_SIGNING_SECRET") === null && noWorker.requests.length === 0 && noWorker.out.includes("is not on this account")
      && !noWorker.out.includes("not a same-named Worker") && quiet(noWorker), noWorker.out);
  const wrong = real(["setup", "--name", "relay-test", "--url", "https://relay-test.example.workers.dev"], { input: `y\n${SIGNING}\ny\n`, workerSecret: OTHER_SIGNING });
  check("the Worker holds another secret (401 every try): retried for 60 s from the first 401 (13 tries), exit 1, says so and what to run",
    wrong.status === 1 && wrong.requests.length === 13 && signedRight(wrong) && wrong.out.includes("Self-test FAILED: HTTP 401 'invalid signature'")
      && wrong.out.includes("refused the signed challenge for 60 s") && JSON.stringify(progress(wrong)) === "[15,30,45]"
      && wrong.out.includes("holds a different Signing Secret") && wrong.out.includes("scripts/slack-relay.sh signing-secret --name relay-test --url https://relay-test.example.workers.dev"),
    wrong.out);
  check("...still prints the Request URL under a warning, but no Slack steps and no activate question (no token, .env.local untouched)",
    wrong.out.indexOf("WARNING: the self-test FAILED") >= 0 && wrong.out.indexOf("WARNING: the self-test FAILED") < wrong.out.indexOf("Slack Request URL:  https://relay-test.example.workers.dev/slack/events")
      && !wrong.out.includes("Activate the laptop now?") && !wrong.out.includes("Socket Mode: turn it OFF") && wrong.secret("RELAY_TOKEN") === null
      && wrong.envUnchanged && wrong.out.includes("activate --name relay-test --url https://relay-test.example.workers.dev") && quiet(wrong), wrong.out);
  const neverLive = real(["signing-secret", "--name", "relay"], { input: "\n\n", curlPlan: "404" });
  const every15 = (r) => progress(r).every((n, i, all) => i === 0 || n - all[i - 1] === 15);
  check("a Worker that never answers (404, health only: nothing entered): 5 min of tries 5 s apart, a progress line every 15 s, exit 1, the new-Worker advice",
    neverLive.status === 1 && neverLive.requests.length === 61 && neverLive.requests.every((q) => q.path === "/relay/health")
      && neverLive.sleeps.length === 60 && neverLive.sleeps.every((s) => s === "5") && progress(neverLive).length === 19 && every15(neverLive)
      && neverLive.out.includes("not answering at https://relay.example.workers.dev after 300 s") && neverLive.out.includes("brand-new workers.dev Worker")
      && neverLive.out.includes("WARNING") && neverLive.secret("SLACK_SIGNING_SECRET") === null, neverLive.out.slice(-600));
  // A host that accepts and never answers: each try spends curl's 10 s too.
  const blackHole = real(["signing-secret", "--url", "http://127.0.0.1:8787"], { input: `${SIGNING}\n`, curlPlan: "slow" });
  check("tries that time out (10 s each) still give up after ~5 min (310 s, 21 tries, not 60 x 15 s), progress every 15 s",
    blackHole.status === 1 && blackHole.requests.length === 21 && blackHole.requests.at(-1).at - blackHole.requests[0].at === 300
      && progress(blackHole)[0] === 25 && every15(blackHole) && blackHole.out.includes("after 310 s") && blackHole.out.includes("no HTTP answer (timed out)"),
    blackHole.out.slice(-600));
  const imposter = real(["signing-secret", "--name", "relay"], { input: `${SIGNING}\ny\n`, curlPlan: "200" });
  check("a 200 without the challenge (not the relay) fails at once: exit 1, one try",
    imposter.status === 1 && imposter.requests.length === 1 && imposter.out.includes("HTTP 200 'shim 200'") && imposter.out.includes("not the relay Worker's answer"), imposter.out);
  const healthImposter = real(["signing-secret", "--name", "relay"], { input: "\n\n", curlPlan: "200" });
  check("...and a /relay/health 200 that is not 'ok' fails the reachability check the same way",
    healthImposter.status === 1 && healthImposter.requests.length === 1 && healthImposter.requests[0].path === "/relay/health"
      && healthImposter.out.includes("HTTP 200 'shim 200'") && healthImposter.out.includes("Self-test FAILED"), healthImposter.out);
  const keepSecret = real(["signing-secret", "--name", "relay"], { input: "\n\n" });
  check("signing-secret with nothing entered: nothing set (no wrangler call), the Worker answers, exit 0 'Nothing changed'",
    keepSecret.status === 0 && keepSecret.steps.length === 0 && keepSecret.out.includes("Nothing changed: the Worker keeps its current Signing Secret"), keepSecret.out);
  const asked = real(["signing-secret", "--name", "relay-x"], { fixture: "OTHER_FLAG=keep\n", input: `https://relay-x.example.workers.dev/slack/events\n${SIGNING}\ny\n` });
  check("signing-secret without --url or a relay in .env.local asks for the URL first, saying the secret comes next, hidden; sets and verifies, then shows activate",
    asked.status === 0 && JSON.stringify(asked.steps) === JSON.stringify([wrangler("whoami"), wrangler("secret list --name relay-x"), wrangler("secret put SLACK_SIGNING_SECRET --name relay-x")])
      && asked.out.includes("the Signing Secret is asked next, hidden")
      && asked.requests[0]?.url === "https://relay-x.example.workers.dev/slack/events" && signedRight(asked)
      && asked.out.includes("Once Slack shows Verified:  scripts/slack-relay.sh activate --name relay-x --url https://relay-x.example.workers.dev") && asked.envUnchanged,
    asked.out);
  const askedWrong = real(["signing-secret", "--name", "relay-x"], { fixture: "OTHER_FLAG=keep\n", input: "https://relay.example.workers.dev\n" });
  check("...a pasted URL of another Worker: exit 1 before any secret is asked or set", askedWrong.status === 1 && askedWrong.out.includes("is not Worker 'relay-x'") && askedWrong.effects === "", askedWrong.out);
  const local = real(["signing-secret", "--url", "http://127.0.0.1:8787"], { input: `${SIGNING}\n` });
  check("signing-secret --url http://127.0.0.1:<port> (a local wrangler dev): no wrangler call at all, only the self-test",
    local.status === 0 && !/^npx /m.test(local.calls) && local.requests[0]?.url === "http://127.0.0.1:8787/slack/events" && signedRight(local)
      && local.out.includes("nothing is set") && !local.out.includes("Socket Mode: turn it OFF") && !local.out.includes("activate --url http"), local.out);
  // xtrace would print the pasted secret on every try: refused before anything runs.
  for (const [how, opts] of [["bash -x", { bashFlags: ["-x"] }], ["SHELLOPTS=xtrace", { env: { SHELLOPTS: "xtrace" } }]]) {
    const traced = real(["signing-secret", "--url", "http://127.0.0.1:8787"], { input: `${SIGNING}\n`, ...opts });
    check(`under ${how}: refused (exit 1) before any prompt, command or request; the secret never printed`,
      traced.status === 1 && traced.out.includes("run it without -x") && traced.effects === "" && traced.requests.length === 0 && quiet(traced), traced.out.slice(-400));
  }

  const rotateNo = real(["rotate-token", "--name", "relay"], { input: "n\n" });
  check("rotate-token answered No: no token generated, nothing put, .env.local untouched, no restart advice",
    rotateNo.status === 0 && rotateNo.effects === "" && rotateNo.envUnchanged && rotateNo.out.includes("Nothing changed") && !rotateNo.out.includes("server.sh restart"),
    rotateNo.calls || rotateNo.out);
  check("...and installs nothing: the npm shim never ran", !/^npm /m.test(rotateNo.calls), rotateNo.calls);
  const rotateYes = real(["rotate-token", "--name", "relay"], { input: "y\n" });
  check("rotate-token answered y installs the pinned wrangler (npm ci) only after the answer, before any wrangler call",
    rotateYes.effects.split("\n")[0] === "npm ci --no-audit --no-fund" && rotateYes.calls.split("\n").filter((l) => l.startsWith("npm ")).length === 1,
    rotateYes.calls);
  check("rotate-token answered y: new token on the Worker, then the token line rewritten in place for the same host, restart advice",
    rotateYes.status === 0 && quiet(rotateYes) && JSON.stringify(rotateYes.steps) === JSON.stringify(["openssl rand -hex 32", wrangler("secret put RELAY_TOKEN --name relay")])
      && rotateYes.secret("RELAY_TOKEN") === SHIM_TOKEN && rotateYes.secret("RELAY_TOKEN", ".env-at-put") === FIXTURE
      && rotateYes.envAfter === `OTHER_FLAG=keep\nSLACK_RELAY_URL=wss://relay.example.workers.dev/relay/connect\n# a comment\nSLACK_RELAY_TOKEN=${SHIM_TOKEN}\n`
      && rotateYes.stored.url === RELAY_URL && rotateYes.stored.token === SHIM_TOKEN
      && rotateYes.out.includes("scripts/server.sh restart"), rotateYes.envAfter);

  const ownTeardown = real(["teardown", "--name", "relay"], { input: "relay\ny\n" });
  check("teardown of the Worker .env.local points at: deletes, removes the two lines, prints the rollback order",
    ownTeardown.status === 0 && JSON.stringify(ownTeardown.steps) === JSON.stringify([wrangler("delete --name relay")])
      && ownTeardown.envAfter === "OTHER_FLAG=keep\n# a comment\n" && quiet(ownTeardown)
      && /1\. scripts\/server\.sh restart[^\n]*\n[^\n]*2\. Slack app -> Socket Mode: ON/.test(ownTeardown.out), ownTeardown.out);
  const otherTeardown = real(["teardown", "--name", "old-relay"], { input: "old-relay\ny\n" });
  check("teardown of another Worker (an account move): deletes it, never offers to touch .env.local",
    otherTeardown.status === 0 && JSON.stringify(otherTeardown.steps) === JSON.stringify([wrangler("delete --name old-relay")])
      && otherTeardown.envUnchanged && otherTeardown.out.includes("is not this Worker's") && !otherTeardown.out.includes("Remove the"), otherTeardown.out);
  const moved = `OTHER_FLAG=keep\nSLACK_RELAY_URL=wss://slack-events-relay.example.workers.dev/relay/connect\nSLACK_RELAY_TOKEN=${OLD_TOKEN}\n`;
  const sameNameUrl = real(["teardown", "--url", "https://slack-events-relay.example-old.workers.dev"], { fixture: moved, input: "slack-events-relay\ny\n" });
  check("same Worker name on both accounts: teardown --url <old host> leaves the new relay's lines alone",
    sameNameUrl.status === 0 && sameNameUrl.envUnchanged && sameNameUrl.out.includes("is not this Worker's") && !sameNameUrl.out.includes("Remove the"), sameNameUrl.out);
  const sameNameAsk = real(["teardown"], { fixture: moved, input: "slack-events-relay\nn\n" });
  check("same name without --url: the host is shown with a same-named-Worker warning before asking; N keeps the lines",
    sameNameAsk.status === 0 && sameNameAsk.envUnchanged && sameNameAsk.out.includes("is on slack-events-relay.example.workers.dev")
      && sameNameAsk.out.includes("not a same-named one on another account") && sameNameAsk.out.includes("Left"), sameNameAsk.out);
  const typo = real(["teardown", "--name", "relay"], { input: "relya\n" });
  check("teardown with a mistyped name: exit 1, nothing deleted", typo.status === 1 && typo.effects === "" && typo.envUnchanged, typo.calls);
  check("...and installs nothing: the npm shim never ran", !/^npm /m.test(typo.calls), typo.calls);
  check("teardown with the name typed installs the pinned wrangler only then, before the delete",
    JSON.stringify(ownTeardown.calls.split("\n").filter((l) => /^(npm|npx) /.test(l)).map((l) => l.split(" ").slice(0, 2).join(" "))) === JSON.stringify(["npm ci", "npx --no-install"]),
    ownTeardown.calls);

  // ---- the relay pair in the store (2.8): the subcommands' store calls ----
  const bare = real(["activate", "--name", "relay", "--url", "https://relay.example.workers.dev"], { fixture: "OTHER_FLAG=keep\n", input: "y\n" });
  check("activate with no SLACK_RELAY_* line in .env.local: the store gets the pair and .env.local is never written (no line added)",
    bare.status === 0 && bare.envUnchanged && bare.stored.url === RELAY_URL && bare.stored.token === SHIM_TOKEN && quiet(bare)
      && bare.out.includes("has no SLACK_RELAY_* line, so only the store changes") && !bare.out.includes("as do the SLACK_RELAY_* line(s)"), bare.out);
  check("...set --check of both keys before the Worker's put (the store still without the token then), the two sets after it",
    JSON.stringify(writes(bare)) === JSON.stringify(["set slack.relayUrl --check", "set slack.relayToken --check", "set slack.relayUrl", "set slack.relayToken"])
      && storeFlagsOk(bare) && putBetween(bare) && !bare.secret("RELAY_TOKEN", ".store-at-put")?.includes(SHIM_TOKEN), JSON.stringify(storeSteps(bare)));

  // The URL already stored and in .env.local: only the token is set. The env
  // file is a symlink to a 0640 CRLF file with an indented token line, a
  // commented one and an `export` one (not an env line for config.js).
  const linked = path.join(tmp, "linked.env");
  const crlf = (token) => `OTHER_FLAG=keep\r\n  SLACK_RELAY_TOKEN=${token}\r\n# SLACK_RELAY_TOKEN=commented-out\r\nSLACK_RELAY_URL=${RELAY_URL}\r\n`
    + "export SLACK_RELAY_TOKEN=not-an-env-line\r\nTAIL=1";
  const same = real(["activate", "--name", "relay"], { fixture: crlf(OLD_TOKEN), linkTo: linked, stored: { url: RELAY_URL, token: STORED_TOKEN }, input: "y\n" });
  check("activate with the URL unchanged (stored, and in .env.local): only slack.relayToken is set, its preflight before the put",
    same.status === 0 && JSON.stringify(writes(same)) === JSON.stringify(["set slack.relayToken --check", "set slack.relayToken"]) && storeFlagsOk(same)
      && putBetween(same) && same.stored.url === RELAY_URL && same.stored.token === SHIM_TOKEN && quiet(same), JSON.stringify(storeSteps(same)) + same.out);
  check("...only the existing token line changes, in place: CRLF, every other byte and the order kept, the comment and `export` lines untouched",
    same.envAfter === crlf(SHIM_TOKEN).replace(`  SLACK_RELAY_TOKEN=${SHIM_TOKEN}`, `SLACK_RELAY_TOKEN=${SHIM_TOKEN}`), JSON.stringify(same.envAfter));
  check("...through the symlink: the link stays a link, the file it names keeps mode 0640", same.envIsLink && same.envMode === 0o640, `${same.envIsLink} ${same.envMode.toString(8)}`);

  const storeStatus = real(["status"], { fixture: "OTHER_FLAG=keep\n", stored: { url: RELAY_URL, token: STORED_TOKEN }, curlPlan: "200" });
  check("status with the pair only in the store: reads both there (get --stdout-fd 3), prints the relay's host and no value",
    storeStatus.status === 0 && storeStatus.out.includes("Relay: relay.example.workers.dev (SLACK_RELAY_URL from the store)")
      && !storeStatus.out.includes(RELAY_URL) && quiet(storeStatus) && storeFlagsOk(storeStatus)
      && JSON.stringify(storeSteps(storeStatus)) === JSON.stringify(["get slack.relayUrl --stdout-fd 3", "get slack.relayToken --stdout-fd 3"]),
    JSON.stringify(storeSteps(storeStatus)) + storeStatus.out);
  check("...the stored token reaches curl on stdin only, as its bearer header, and nothing is written",
    storeStatus.requests.length === 1 && storeStatus.requests[0].url === "https://relay.example.workers.dev/relay/health"
      && storeStatus.requests[0].raw.includes(`Authorization: Bearer ${STORED_TOKEN}`) && !storeStatus.calls.includes(STORED_TOKEN)
      && storeStatus.storeUnchanged && storeStatus.envUnchanged, storeStatus.calls);
  const fileWins = real(["status"], { stored: { url: "wss://stale.example.workers.dev/relay/connect", token: STORED_TOKEN }, curlPlan: "200" });
  check("status with .env.local lines and a different stored pair: the lines answer, as for the server (no store read)",
    fileWins.status === 0 && fileWins.requests[0]?.url === "https://relay.example.workers.dev/relay/health"
      && fileWins.requests[0].raw.includes(`Authorization: Bearer ${OLD_TOKEN}`) && fileWins.store.length === 0 && quiet(fileWins), fileWins.out);

  const tornDown = real(["teardown", "--name", "relay"], { stored: { url: RELAY_URL, token: STORED_TOKEN }, input: "relay\ny\n" });
  check("teardown unsets both keys in one call and removes the two lines .env.local has",
    tornDown.status === 0 && tornDown.stored.url === null && tornDown.stored.token === null && tornDown.envAfter === "OTHER_FLAG=keep\n# a comment\n"
      && JSON.stringify(writes(tornDown)) === JSON.stringify(["unset slack.relayUrl slack.relayToken --check", "unset slack.relayUrl slack.relayToken"])
      && storeFlagsOk(tornDown) && quiet(tornDown),
    JSON.stringify(storeSteps(tornDown)) + tornDown.out);
  const tornOrder = tornDown.calls.split("\n");
  const tornAt = (re) => tornOrder.findIndex((line) => re.test(line));
  check("...its unset --check runs before the Worker's delete, the unset after it",
    tornAt(/secrets\.mjs unset .* --check /) >= 0 && tornAt(/secrets\.mjs unset .* --check /) < tornAt(/wrangler delete /)
      && tornAt(/wrangler delete /) < tornAt(/secrets\.mjs unset (?!.* --check )/), tornDown.calls);
  const newerTeardown = real(["teardown", "--name", "relay"], { stored: { url: RELAY_URL, token: STORED_TOKEN, version: 99 }, input: "relay\ny\n" });
  check("teardown with a store that refuses writes (a newer secrets.json): exit 1 before the delete, nothing deleted or changed",
    newerTeardown.status === 1 && newerTeardown.steps.length === 0 && newerTeardown.out.includes("nothing deleted")
      && newerTeardown.out.includes("newer version") && newerTeardown.storeUnchanged && newerTeardown.envUnchanged
      && JSON.stringify(writes(newerTeardown)) === JSON.stringify(["unset slack.relayUrl slack.relayToken --check"]) && quiet(newerTeardown),
    JSON.stringify(storeSteps(newerTeardown)) + newerTeardown.out);
  const storeTeardown = real(["teardown", "--name", "relay"], { fixture: "OTHER_FLAG=keep\n", stored: { url: RELAY_URL, token: STORED_TOKEN }, input: "relay\ny\n" });
  check("teardown of a pair only in the store: its SLACK_RELAY_URL says it is this Worker's; both keys unset, .env.local untouched",
    storeTeardown.status === 0 && storeTeardown.stored.url === null && storeTeardown.stored.token === null && storeTeardown.envUnchanged
      && storeTeardown.out.includes("SLACK_RELAY_URL (in the store) is on relay.example.workers.dev"), storeTeardown.out);
  const keepOther = real(["teardown", "--name", "relay-test"], { fixture: "OTHER_FLAG=keep\n", stored: { url: RELAY_URL, token: STORED_TOKEN }, input: "relay-test\ny\n" });
  check("teardown of another Worker leaves a stored pair alone", keepOther.status === 0 && keepOther.storeUnchanged && writes(keepOther).length === 0
    && keepOther.out.includes("is not this Worker's"), keepOther.out);
  const signingStore = real(["signing-secret", "--name", "relay"], { fixture: "OTHER_FLAG=keep\n", stored: { url: RELAY_URL, token: STORED_TOKEN }, input: `${SIGNING}\ny\n` });
  check("signing-secret stores nothing locally: its Worker URL from the store's SLACK_RELAY_URL, no store write",
    signingStore.status === 0 && signingStore.out.includes("Worker URL: https://relay.example.workers.dev (from SLACK_RELAY_URL in the store)")
      && writes(signingStore).length === 0 && signingStore.storeUnchanged && signingStore.envUnchanged, signingStore.out);

  // Static: secrets travel on stdin only, and no output line names the token.
  const source = fs.readFileSync(SCRIPT, "utf8");
  const code = source.split("\n").filter((line) => !/^\s*#/.test(line));
  const secretPuts = code.filter((line) => /wrangler_cmd secret put/.test(line));
  check("static: every `secret put` is fed by printf on stdin", secretPuts.length > 0 && secretPuts.every((l) => /printf '%s' "\$value" \| wrangler_cmd secret put/.test(l)), secretPuts.join(" | "));
  const storeWrites = code.filter((line) => /secrets_cli set\b/.test(line));
  check("static: the one store write (secrets.mjs set) takes its value on stdin, fed by printf",
    storeWrites.length === 1 && /printf '%s' "\$2" \| secrets_cli set "\$1" /.test(storeWrites[0]), storeWrites.join(" | "));
  const curls = code.filter((line) => /(^|\|)\s*curl\s/.test(line));
  check("static: every curl reads its headers (bearer, signature) from stdin (-H @-), fed by printf",
    curls.length === 2 && curls.every((l) => /printf '[^']*' "\$(token|headers)" \| curl .*-H @-/.test(l)), curls.join(" | "));
  // The pasted secret reaches only bash tests, put_secret's stdin and node's stdin.
  const secretUses = code.filter((line) => /\$\{?secret\b/.test(line));
  const secretAllowed = [/^\s*local /, /^\s*printf '%s\\n%s\\n%s' "\$secret" "\$ts" "\$body" \| node -e '$/, /^\s*secret="\$\{secret[#%]/,
    /\[ -z "\$secret" \]/, /\[\[ "\$secret" =~/, /put_secret SLACK_SIGNING_SECRET "\$secret"$/, /self_test "\$origin" challenge "\$secret"$/,
    /try_signed_challenge "\$origin" "\$secret"/, /slack_signature "\$secret" "\$ts" "\$body"/];
  const strays = secretUses.filter((line) => !secretAllowed.some((re) => re.test(line)));
  check("static: the pasted secret only reaches bash tests and stdin (wrangler's, node's HMAC), never argv or env",
    secretUses.length >= 6 && strays.length === 0 && !/export\s+secret|secret=[^ ]* +(node|curl|npx)/.test(code.join("\n")), strays.join(" | "));
  const leaks = code.filter((line) => /\b(say|dry|echo|die)\b.*\$\{?(token|signing|value|secret)\b/.test(line));
  check("static: no say/dry/echo/die line prints a token or secret variable", leaks.length === 0, leaks.join(" | "));
  check("static: the script stores no account id or real host", !/CLOUDFLARE_ACCOUNT_ID=|account_id\s*=/.test(code.join("\n")));
  // Where the secret is asked for, every read is hidden and there is no y/N
  // (a plain read echoes a secret pasted at it).
  const flowStart = code.findIndex((line) => /^signing_secret_flow\(\) \{$/.test(line));
  const flow = code.slice(flowStart, code.indexOf("}", flowStart));
  const flowReads = flow.filter((line) => /\bread\b/.test(line));
  check("static: signing_secret_flow reads only hidden (read -r -s) and asks no visible y/N",
    flowStart >= 0 && flowReads.length > 0 && flowReads.every((l) => /\bread -r -s\b/.test(l)) && !flow.some((l) => /\bconfirm\b/.test(l)), flowReads.join(" | "));

  // Across every real run: no pasted secret in any shimmed command's argv
  // (wrangler, node, curl) or environment, in a request curl sent (its argv
  // and the headers it read on stdin), or in the script's output.
  const sentSecret = (r) => r.requests.some((q) => [SIGNING, OTHER_SIGNING].some((s) => q.raw.includes(s)));
  const TOKENS = [SIGNING, OTHER_SIGNING, SHIM_TOKEN, STORED_TOKEN, OLD_TOKEN];
  const leakyRuns = realRuns.filter((r) => r.calls.includes("ENV-LEAK") || TOKENS.some((s) => r.calls.includes(s)) || sentSecret(r) || !quiet(r));
  check(`no secret or token in any command's argv or env, in any request sent, or in output (${realRuns.length} real runs; node and curl ran)`,
    leakyRuns.length === 0 && realRuns.some((r) => /^node -e /m.test(r.calls)) && realRuns.some((r) => /^curl /m.test(r.calls)),
    leakyRuns.map((r) => r.calls.split("\n").find((l) => l.includes("ENV-LEAK")) || (sentSecret(r) ? "a request" : "argv/output")).join(" | "));
  // ps through the node stub, at every store call: the processes' argv as the
  // OS shows them, a store write among them.
  const psRuns = realRuns.filter((r) => r.ps);
  check(`no token in ps's argv at any store call (${psRuns.length} runs snapshotted, a secrets.mjs set in flight among them)`,
    psRuns.some((r) => /secrets\.mjs set slack\.relayToken/.test(r.ps)) && !psRuns.some((r) => TOKENS.some((t) => r.ps.includes(t))),
    psRuns.filter((r) => TOKENS.some((t) => r.ps.includes(t))).length);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-slack-relay-script");
