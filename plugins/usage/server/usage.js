// plugins/usage/server/usage.js — the usage plugin's reads behind GET
// /api/usage (phase 3 increment 3.9: server.js's "Agent usage limits" block,
// moved faithfully into createUsage). Per provider, each read runs only while
// its feature is on (manifest.js): claudeOauth, codex (its rollouts),
// codexLive (the app-server read and the credit analytics), cursor and
// anthropicAdminCost. Nothing runs at load: register() (index.js) builds it, the late
// boot hook loads usage.json, and the FE bar's poll drives every read.
import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  childEnv, claudeConfigDir, codexDefaultSessionsDir, codexHome, createLogger, fetchResilient, isPlainObject,
  loadStateFile, readResilientJson, stateFileRow, toFiniteNumber, writeAtomicJson,
} from "../../../plugin-sdk.js";
import { readCodexMonthlyCreditUsage } from "./codex-credit-usage.js";
import { isAccountCodexLimit, pickAccountRateLimits } from "./codex-usage.js";
import { readCursorUsage } from "./cursor-usage.js";
import { normalizeClaudeCreditUsage, normalizeCodexCreditUsage } from "./usage-credits.js";

const execFileAsync = promisify(execFile);

// Claude Code's OAuth access token: the login Keychain (`security`) where the
// plugin has it (macOS), else, best effort, the credentials file Claude Code
// keeps on Linux (<claudeConfigDir>/.credentials.json). null when neither has
// one; `absent` (default null) instead when the credential is really not there
// (`security` exit 44, errSecItemNotFound; no credentials file; no token in
// it), so a caller can tell "not signed in" from a failed read (a locked
// Keychain, the timeout, a half-written file).
export async function claudeOauthToken({ keychain, credentialsFile, run = execFileAsync, readFile = fs.readFile, absent = null }) {
  let raw;
  try {
    raw = keychain
      ? (await run("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 4000 })).stdout
      : await readFile(credentialsFile, "utf8");
  } catch (error) {
    return error?.code === (keychain ? 44 : "ENOENT") ? absent : null;
  }
  try {
    return JSON.parse(raw)?.claudeAiOauth?.accessToken || absent;
  } catch {
    return null;
  }
}

// deps: statePath (usage.json), backupDir and onProblem (the state-file load's
// quarantine and card), readRow (ctx.config.value), secrets, features (the
// feature name -> on), codexPath ("" without codex), terminalPath (the codex
// child's PATH), keychain (read the token with `security`), execFileImpl
// (the platform adapter's execAsync, for the cursor reader) and claudeToken
// (the token read, claudeOauthToken's signature; a probe's stand-in).
export function createUsage({
  statePath, backupDir, onProblem, readRow, secrets, features, codexPath, terminalPath, keychain, execFileImpl,
  claudeToken = claudeOauthToken,
}) {
  const usageLog = createLogger("usage");
  const stateLog = createLogger("state");
  // The 5h/weekly windows barely move minute-to-minute, and the Claude OAuth
  // usage endpoint rate-limits the (shared) token, so cache a good fetch for a
  // while and only retry quickly after a failure (never for an unconfigured
  // provider: refreshUsage).
  const USAGE_CACHE_TTL_MS = 5 * 60_000;
  const USAGE_RETRY_TTL_MS = 60_000;
  const NO_CLAUDE_TOKEN = Symbol("no Claude token");
  let usageCache = { at: 0, ttl: USAGE_CACHE_TTL_MS, data: null };
  // The anthropic Disconnect advances it (forgetClaudeCost): a cost read that
  // awaited across it drops what it fetched with the old key (core's
  // integrationEpochs.anthropic until 3.9).
  let anthropicEpoch = 0;
  // Last successful read per provider, so a transient rate-limit/error keeps the
  // last known numbers in the widget instead of making it vanish. Persisted to
  // disk because the in-memory cache alone is wiped on every server restart
  // (frequent here: each merged request redeploys the server) — after a restart
  // the rate-limited Claude endpoint often 429s on the first
  // fetch, so without an on-disk fallback the widget vanishes until it happens to
  // answer again.
  const USAGE_STATE_PATH = statePath;
  // usage.json from a newer version is read, never written this session.
  let usageStateReadOnly = false;

  // A corrupt file is quarantined with a card (state-files.js); the widget then
  // starts from no last-good numbers, as it did on a read error.
  function loadLastGoodUsage() {
    const loaded = loadStateFile(USAGE_STATE_PATH, {
      name: "usage",
      version: stateFileRow("usage").version,
      validate: (json) => (isPlainObject(json) ? true : "is not an object"),
      defaults: () => null,
      backupDir,
      onProblem,
      log: stateLog,
    });
    usageStateReadOnly = loaded.status === "newer";
    const payload = loaded.data;
    return {
      claude: payload?.claude ?? null,
      codex: payload?.codex ?? null,
      cursor: payload?.cursor ?? null,
      claudeCost: payload?.claudeCost ?? null,
      codexLiveAttemptAt: toFiniteNumber(payload?.codexLiveAttemptAt),
      codexCreditAttemptAt: toFiniteNumber(payload?.codexCreditAttemptAt),
    };
  }

  // Loaded by load() (the late boot hook, or the first read or Disconnect before it).
  let lastGoodUsage = null;

  // True once usage.json holds lastGoodUsage; false when it was not written (a
  // newer version's file, read-only, or a failed write).
  function saveLastGoodUsage() {
    if (usageStateReadOnly) return false;
    try {
      writeAtomicJson(USAGE_STATE_PATH, { version: stateFileRow("usage").version, ...lastGoodUsage });
      return true;
    } catch (error) {
      usageLog.warn("Unable to persist usage state:", error.message);
      return false;
    }
  }

  function usageWindow(pct, resetsAt) {
    const value = Number(pct);
    if (pct == null || Number.isNaN(value)) return null;
    return {
      pct: Math.max(0, Math.min(100, Math.round(value))),
      resetsAt: resetsAt ?? null,
    };
  }

  // A window with a boundary in the future is live — count down to it. A missing
  // boundary (Anthropic sends `resets_at: null` when idle) or an elapsed one means
  // the window is over: usage is back at 0 and the next window only starts on next
  // use, so there is nothing to count down to. Never fabricate "now + window" —
  // it re-anchors on every fetch and reads as a countdown frozen at the window
  // length. Applied at serve time (not fetch time) so cached/persisted snapshots
  // expire too: codex snapshots only refresh when codex is actually used.
  function expireUsageWindow(win, now) {
    if (!win || !win.resetsAt) return win;
    const resetMs = new Date(win.resetsAt).getTime();
    if (Number.isNaN(resetMs) || resetMs > now) return win;
    return { pct: 0, resetsAt: null };
  }

  // Keep refresh timestamps private. Calendar-month totals cannot carry into the
  // next month; analytics exposes its period and provider freshness so consumed
  // credits can be shown without inventing an individual allowance.
  function publicCreditUsage(credits, now, monthBound) {
    if (!credits || typeof credits !== "object") return null;
    const analytics = credits.source === "codex-usage-analytics";
    if ((monthBound || analytics) && credits.month !== costMonth(new Date(now))) return null;
    const number = (value) => {
      const parsed = Number(value);
      return value != null && Number.isFinite(parsed) ? parsed : null;
    };
    let pct = number(credits.pct);
    let used = number(credits.used);
    const limit = number(credits.limit);
    let resetsAt = credits.resetsAt ?? null;
    if (resetsAt) {
      const resetMs = new Date(resetsAt).getTime();
      if (!Number.isNaN(resetMs) && resetMs <= now) {
        pct = 0;
        used = 0;
        resetsAt = null;
      }
    }
    if (pct == null && used == null && limit == null) return null;
    return {
      pct,
      used,
      limit,
      currency:
        typeof credits.currency === "string" ? credits.currency : null,
      resetsAt,
      ...(credits.pool === "team" || credits.pool === "individual"
        ? { pool: credits.pool }
        : {}),
      ...(analytics ? {
        source: credits.source,
        month: credits.month,
        asOf: credits.asOf ?? null,
      } : {}),
    };
  }

  function expireUsage(provider, now, creditMonthBound = false) {
    if (!provider) return null;
    const out = {
      fiveHour: expireUsageWindow(provider.fiveHour, now),
      weekly: expireUsageWindow(provider.weekly, now),
    };
    const credits = publicCreditUsage(provider.credits, now, creditMonthBound);
    if (credits) out.credits = credits;
    const included = publicCreditUsage(provider.included, now, creditMonthBound);
    const extra = publicCreditUsage(provider.extra, now, creditMonthBound);
    const cap = publicCreditUsage(provider.cap, now, creditMonthBound);
    if (included) out.included = included;
    if (extra) out.extra = extra;
    if (cap) out.cap = cap;
    return out.fiveHour || out.weekly || credits || included || extra || cap
      ? out
      : null;
  }

  function claudeWindow(win) {
    if (!win) return null;
    let resetsAt = null;
    if (win.resets_at) {
      const parsed = new Date(win.resets_at).getTime();
      if (!Number.isNaN(parsed)) resetsAt = new Date(parsed).toISOString();
    }
    return usageWindow(win.utilization, resetsAt);
  }

  // The Claude row reads Claude Code's OAuth token (claudeOauthToken: the login
  // Keychain on macOS, the credentials file elsewhere) and sends it here, only
  // while the claudeOauth feature is on (refreshUsage skips readClaudeUsage otherwise).
  // Overridable so a probe can point the usage read at a local http.createServer;
  // an isolated instance's =1 takes effect only with this URL set (the keychain
  // read is PATH-shimmed separately).
  // The row has no default (set vs unset is the isolated gate), so the public
  // URL stays here.
  const CLAUDE_USAGE_URL = readRow("integrations.claudeUsage.url") || "https://api.anthropic.com/api/oauth/usage";
  const claudeCredentialsFile = () => path.join(claudeConfigDir(), ".credentials.json");

  // The usage, null for a failed read (the token's included), or
  // NO_CLAUDE_TOKEN when there is no token to send (Claude Code not signed in
  // here: claudeOauthToken's `absent`), which refreshUsage counts as
  // unconfigured, not as a miss to retry.
  async function readClaudeUsage() {
    const token = await claudeToken({ keychain, credentialsFile: claudeCredentialsFile(), absent: NO_CLAUDE_TOKEN });
    if (token === NO_CLAUDE_TOKEN) return NO_CLAUDE_TOKEN;
    if (!token) return null;
    try {
      // fetchResilient (not a bare AbortSignal.timeout): the 2026-07-06 dark-wake
      // fix — this read shares the rate-limited token, and a momentary wifi stall
      // should ride through one retry instead of dropping the whole usage payload.
      const resp = await fetchResilient(
        CLAUDE_USAGE_URL,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "anthropic-beta": "oauth-2025-04-20",
          },
        },
        { timeoutMs: 6000, retries: 1 },
      );
      if (!resp.ok) {
        // `fetch` resolves at headers; release the resilient timer on this early
        // return since we never consume the body via readResilientJson.
        resp.disposeResilientAbort?.();
        return null;
      }
      const data = await readResilientJson(resp);
      const fiveHour = claudeWindow(data?.five_hour);
      const weekly = claudeWindow(data?.seven_day);
      const normalizedCredits = normalizeClaudeCreditUsage(data);
      const credits = normalizedCredits
        ? { ...normalizedCredits, month: costMonth(new Date()) }
        : null;
      if (!fiveHour && !weekly && !credits) return null;
      return { fiveHour, weekly, credits };
    } catch {
      return null;
    }
  }

  // All ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, newest mtime first. Rollouts
  // are filed under the session's *start* date, but a resumed session keeps
  // appending to its original file — so the freshest rate_limits snapshot can live
  // in a days-old date dir. Picking "newest file in the newest dir" reads stale
  // limits; order everything by mtime instead. The root is the default home's
  // (agent-adapter-codex.js codexDefaultSessionsDir: CODEX_HOME is not read here).
  async function listCodexRollouts() {
    const root = codexDefaultSessionsDir();
    const subdirs = async (dir) => {
      try {
        return (await fs.readdir(dir, { withFileTypes: true }))
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        return [];
      }
    };
    const files = [];
    for (const y of await subdirs(root)) {
      for (const m of await subdirs(path.join(root, y))) {
        for (const d of await subdirs(path.join(root, y, m))) {
          const dayDir = path.join(root, y, m, d);
          let entries;
          try {
            entries = await fs.readdir(dayDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            if (!entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
            const full = path.join(dayDir, entry.name);
            try {
              files.push({ full, mtime: (await fs.stat(full)).mtimeMs });
            } catch {
              /* skip unreadable */
            }
          }
        }
      }
    }
    return files.sort((a, b) => b.mtime - a.mtime).map((f) => f.full);
  }

  // Codex reports `resets_at` (epoch seconds) as the current window's end. An
  // elapsed boundary means the window is over — expireUsageWindow() zeroes it at
  // serve time, so just pass the provider's boundary through.
  function codexWindow(win) {
    if (!win) return null;
    const resetsAt =
      typeof win.resets_at === "number" && win.resets_at > 0
        ? new Date(win.resets_at * 1000).toISOString()
        : null;
    return usageWindow(win.used_percent, resetsAt);
  }

  // How many newest-mtime rollouts to inspect, and how much of each to read.
  // Rollouts can be tens of MB; the freshest rate_limits line sits near the end,
  // so a tail read is enough. CANDIDATES is the base scan (enough to cover the
  // freshest window in the common case); MAX_SCAN is how far we keep digging when
  // the newest files are all model-specific buckets and the account-level snapshot
  // hasn't surfaced yet (see readCodexUsage).
  const CODEX_ROLLOUT_CANDIDATES = 8;
  const CODEX_ROLLOUT_MAX_SCAN = 40;
  const CODEX_ROLLOUT_TAIL_BYTES = 512 * 1024;

  // Last rate_limits event in the file's tail, with its event timestamp so
  // snapshots from different files can be compared.
  async function lastCodexRateLimits(file) {
    let fh;
    try {
      fh = await fs.open(file, "r");
      const { size } = await fh.stat();
      const length = Math.min(size, CODEX_ROLLOUT_TAIL_BYTES);
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, size - length);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes("rate_limits")) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const rl = obj?.payload?.rate_limits;
        if (rl) return { rl, at: new Date(obj.timestamp ?? 0).getTime() || 0 };
      }
      return null;
    } catch {
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  // Codex used to expose two windows positionally (`primary` = 5-hour,
  // `secondary` = weekly), but dropped the 5-hour window ~2026-07-12: now
  // `primary` carries the WEEKLY window and `secondary` is null. Trusting slot
  // order therefore painted the weekly value in the 5h spot and left weekly
  // blank. Classify each present window by its own `window_minutes` instead
  // (a window is the 5-hour one only if it explicitly declares a sub-day length;
  // everything else — including the surviving weekly window — is weekly), so a
  // missing window stays null and the FE renders "–".
  function classifyCodexWindows(rl) {
    let fiveHour = null;
    let weekly = null;
    for (const win of [rl?.primary, rl?.secondary]) {
      if (!win) continue;
      const minutes = Number(win.window_minutes);
      if (Number.isFinite(minutes) && minutes < 1440) {
        fiveHour = fiveHour || codexWindow(win);
      } else {
        weekly = weekly || codexWindow(win);
      }
    }
    return { fiveHour, weekly };
  }

  // Codex reports rate limits per bucket: the ACCOUNT-level limit (`limit_id`
  // "codex", `limit_name` null — the one the `codex` CLI's own status shows) plus
  // optional model-specific sub-limits (e.g. `limit_id` "codex_bengalfox",
  // `limit_name` "GPT-5.3-Codex-Spark"), which are usually near-zero. Since we key
  // off the freshest snapshot, running a niche model last would otherwise swap the
  // widget onto that model's numbers — a wrong, jumpy weekly %. The named buckets
  // are the model-specific ones, so treat the unnamed bucket as the account limit.

  // The codex CLI's own `/status` does NOT read the rollout files: since 0.144 the
  // TUI asks its app-server for `account/rateLimits/read`, which fetches the LIVE
  // account numbers. Rollout `rate_limits` snapshots only advance when codex
  // actually takes a turn, so after an idle stretch — or a window reset — the
  // scanned value can be days old and disagree wildly with `/status` (2026-07-27:
  // the newest rollout snapshot said 53% weekly while the live read said 4%,
  // because a rate-limit-reset credit had opened a new weekly window since the
  // last codex turn). Ask the same app-server the TUI asks — but SPARINGLY (see
  // the policy at readCodexUsage), because each read costs a process. This rate
  // endpoint can omit numeric credits when no individual cap is configured;
  // the separate workspace-user analytics endpoint still reports consumed credits.
  const CODEX_APP_SERVER_TIMEOUT_MS = 12_000;
  const CODEX_RATE_LIMITS_RPC_ID = 2;

  // app-server shape (camelCase, `resetsAt` epoch seconds) → the rollout shape the
  // classifier already speaks, so both sources share one code path.
  function liveCodexRateLimits(rl) {
    if (!rl) return null;
    const win = (w) =>
      w
        ? {
            used_percent: w.usedPercent,
            window_minutes: w.windowDurationMins,
            resets_at: w.resetsAt,
          }
        : null;
    return {
      limit_name: rl.limitName ?? null,
      primary: win(rl.primary),
      secondary: win(rl.secondary),
      individual_limit: rl.individualLimit ?? null,
    };
  }

  // One short-lived `codex app-server` per read (stdio JSON-RPC: initialize →
  // initialized → account/rateLimits/read). Killed on answer/timeout/error — a
  // stray daemon here would be exactly the process-leak class leak-monitor.js
  // exists to catch.
  function readCodexUsageLive() {
    return new Promise((resolve) => {
      // Codex not installed: nothing to spawn.
      if (!codexPath) {
        resolve(null);
        return;
      }
      let child;
      try {
        child = spawn(codexPath, ["app-server"], {
          stdio: ["pipe", "pipe", "ignore"],
          env: childEnv({ PATH: terminalPath }, { purpose: "tool" }),
        });
      } catch {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), CODEX_APP_SERVER_TIMEOUT_MS);
      child.on("error", () => finish(null));
      child.on("exit", () => finish(null));
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.id !== CODEX_RATE_LIMITS_RPC_ID) continue;
          if (msg.error || !msg.result) {
            finish(null);
            return;
          }
          try {
            const rl = liveCodexRateLimits(pickAccountRateLimits(msg.result));
            finish(rl ? { rl, at: Date.now() } : null);
          } catch {
            finish(null);
          }
          return;
        }
      });
      child.stdin.on("error", () => finish(null));
      try {
        child.stdin.write(
          `${[
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                clientInfo: { name: "scriptorium", title: "Scriptorium", version: "1.0.0" },
              },
            },
            { jsonrpc: "2.0", method: "initialized", params: {} },
            {
              jsonrpc: "2.0",
              id: CODEX_RATE_LIMITS_RPC_ID,
              method: "account/rateLimits/read",
              params: {},
            },
          ]
            .map((msg) => JSON.stringify(msg))
            .join("\n")}\n`,
        );
      } catch {
        finish(null);
      }
    });
  }

  // Freshest account-level `rate_limits` snapshot across the newest rollouts —
  // free (a few tail reads), and exactly what codex wrote on its last turn.
  async function readCodexRolloutSnapshot() {
    const files = (await listCodexRollouts()).slice(0, CODEX_ROLLOUT_MAX_SCAN);
    let bestAccount = null;
    let bestAny = null;
    let scanned = 0;
    for (const file of files) {
      const snap = await lastCodexRateLimits(file);
      scanned++;
      if (snap) {
        if (!bestAny || snap.at > bestAny.at) bestAny = snap;
        if (
          isAccountCodexLimit(snap.rl) &&
          (!bestAccount || snap.at > bestAccount.at)
        ) {
          bestAccount = snap;
        }
      }
      // The account-level ("codex", limit_name null) bucket is the one the CLI's
      // own /status shows, so it's what the widget must track. A file only offers
      // an account snapshot when its LAST rate_limits line is account-level; a
      // stretch of model-specific sessions (e.g. GPT-5.3-Codex-Spark →
      // "codex_bengalfox", usually ~0%) can therefore push the account reading
      // past the base scan, and falling back to a model bucket would paint a
      // near-0% weekly. Cover the base window for freshness, then keep digging
      // (bounded by MAX_SCAN) until an account snapshot surfaces.
      if (scanned >= CODEX_ROLLOUT_CANDIDATES && bestAccount) break;
    }
    // Prefer the freshest account-level snapshot; fall back to any bucket only
    // when no account-level one is present, so the widget never blanks.
    return bestAccount || bestAny;
  }

  // How long a rollout snapshot counts as "codex just told us" — inside this
  // window the file IS the live truth, so there is nothing to spawn for.
  const CODEX_ROLLOUT_TRUST_MS = readRow("usage.codex.rolloutTrustMs");
  // Floor between two app-server reads (attempts, not successes — a broken/absent
  // codex must not retry every poll).
  const CODEX_LIVE_TTL_MS = readRow("usage.codex.liveTtlMs");
  // The app-server read and the credit analytics run only while the codexLive
  // feature is on (REPORT_VIEWER_CODEX_LIVE_USAGE=1); off, the rollout files are
  // the only source and no request leaves the machine.
  // Normalize either source once, retaining fetchedAt only in the persisted
  // server-side credit snapshot. Rollouts currently carry individual_limit:null,
  // but accepting it here means a future CLI can make the live read unnecessary.
  function codexUsageSnapshot(snapshot) {
    if (!snapshot) return null;
    const { fiveHour, weekly } = classifyCodexWindows(snapshot.rl);
    const normalizedCredits = normalizeCodexCreditUsage(snapshot.rl);
    const credits = normalizedCredits
      ? { ...normalizedCredits, fetchedAt: snapshot.at }
      : null;
    if (!fiveHour && !weekly && !credits) return null;
    return { at: snapshot.at, usage: { fiveHour, weekly, credits } };
  }

  // A successful live credit read survives deploys through usage.json. Seed both
  // the last-live candidate and the 30-minute process floor from it so a restart
  // does not immediately spawn another app-server.
  function persistedCodexLiveSnapshot() {
    const provider = lastGoodUsage.codex;
    // Analytics fetch time says nothing about rate-limit window freshness.
    if (provider?.credits?.source === "codex-usage-analytics") return null;
    const at = Number(provider?.credits?.fetchedAt);
    if (!provider || !Number.isFinite(at) || at <= 0) return null;
    return {
      at,
      usage: {
        fiveHour: provider.fiveHour ?? null,
        weekly: provider.weekly ?? null,
        credits: provider.credits,
      },
    };
  }

  // Last successful app-server read and last ATTEMPT. Failures count for the
  // in-process floor; successful credit reads also seed it after a restart.
  // Seeded from usage.json by load().
  let codexLiveSnapshot = null;
  let codexLiveAttemptAt = 0;
  let codexCreditAttemptAt = 0;
  let codexAnalyticsCredits = null;
  let codexUsageInFlight = null;

  // The last-good load (usage.json), once: the late boot hook, or whichever of
  // the first read and a Disconnect comes before it. A cost line with no admin
  // key is dropped here: a Disconnect while the plugin was off left it behind.
  function load() {
    if (lastGoodUsage) return;
    lastGoodUsage = loadLastGoodUsage();
    codexLiveSnapshot = persistedCodexLiveSnapshot();
    codexLiveAttemptAt = Math.max(
      codexLiveSnapshot?.at ?? 0,
      lastGoodUsage.codexLiveAttemptAt,
    );
    codexCreditAttemptAt = lastGoodUsage.codexCreditAttemptAt;
    codexAnalyticsCredits = lastGoodUsage.codex?.credits?.source === "codex-usage-analytics"
      ? lastGoodUsage.codex.credits
      : null;
    if (lastGoodUsage.claudeCost && !secrets?.get("anthropic.adminKey")) {
      lastGoodUsage.claudeCost = null;
      saveLastGoodUsage();
    }
  }

  // Concurrent widget polls share the read, including its analytics fallback.
  // Otherwise a second poll can see the newly-set retry floor before the first
  // result arrives and race an older cached total back into persisted state.
  async function readCodexUsage() {
    if (codexUsageInFlight) return codexUsageInFlight;
    codexUsageInFlight = refreshCodexUsage();
    try {
      return await codexUsageInFlight;
    } finally {
      codexUsageInFlight = null;
    }
  }

  // Rollout files remain the cheapest source for 5h/weekly windows. Credits are
  // selected independently because current Team rollouts include the field but
  // leave it null. The app-server can supply individualLimit, or usage analytics
  // supplies consumed monthly credits without an allowance for uncapped seats.
  //
  // Codex writes a fresh `rate_limits` line on every turn, so while codex is
  // being used the newest rollout already carries what a live read would return —
  // trust a recent rollout (or one newer than our last live read) for those
  // windows. Independently, make at most one existing rateLimits/read RPC per
  // LIVE_TTL_MS for credits. If native numeric credits are unavailable, refresh
  // analytics on its own persisted floor using the same CLI login. Its timestamp
  // must never make the rate-limit windows look newer.
  async function refreshCodexUsage() {
    try {
      const now = Date.now();
      const rollout = await readCodexRolloutSnapshot();
      const rolloutUsage = codexUsageSnapshot(rollout);
      // A rollout newer than our last live read means codex took a turn since —
      // that line is the newer truth. With no live read yet (fresh boot) there is
      // nothing to compare against, so only recency can vouch for the file.
      const rolloutIsCurrent =
        rollout &&
        (now - rollout.at < CODEX_ROLLOUT_TRUST_MS ||
          (codexLiveSnapshot != null && rollout.at > codexLiveSnapshot.at));
      const rolloutCreditAt = Number(
        rolloutUsage?.usage?.credits?.fetchedAt,
      );
      const refreshEvidenceAt = Math.max(
        codexLiveAttemptAt,
        Number.isFinite(rolloutCreditAt) ? rolloutCreditAt : 0,
      );
      if (
        features.codexLive &&
        now - refreshEvidenceAt >= CODEX_LIVE_TTL_MS
      ) {
        codexLiveAttemptAt = now;
        lastGoodUsage.codexLiveAttemptAt = now;
        const live = codexUsageSnapshot(await readCodexUsageLive());
        if (live) {
          codexLiveSnapshot = live;
        }
      }

      // Keep the rollout-first window policy unchanged: a current file snapshot
      // wins even when the independent credit refresh just produced live windows.
      // If it is stale, newest wins; either source remains a null-window fallback.
      const windowCandidates = rolloutIsCurrent
        ? [rolloutUsage, codexLiveSnapshot].filter(Boolean)
        : [codexLiveSnapshot, rolloutUsage]
            .filter(Boolean)
            .sort((a, b) => b.at - a.at);
      let windows = null;
      for (const candidate of windowCandidates) {
        const { fiveHour, weekly } = candidate.usage;
        if (fiveHour || weekly) {
          windows = { fiveHour, weekly };
          break;
        }
      }
      if (
        !windows &&
        (lastGoodUsage.codex?.fiveHour || lastGoodUsage.codex?.weekly)
      ) {
        windows = {
          fiveHour: lastGoodUsage.codex.fiveHour ?? null,
          weekly: lastGoodUsage.codex.weekly ?? null,
        };
      }

      const creditCandidates = [
        codexLiveSnapshot?.usage?.credits,
        rolloutUsage?.usage?.credits,
        codexAnalyticsCredits,
        lastGoodUsage.codex?.credits,
      ].filter((credits) => credits && (
        credits.source !== "codex-usage-analytics" ||
        credits.month === costMonth(new Date(now))
      ));
      const hasFreshNativeCredits = creditCandidates.some((credits) =>
        credits.source !== "codex-usage-analytics" &&
        now - Number(credits.fetchedAt || 0) < CODEX_LIVE_TTL_MS,
      );
      if (features.codexLive && !hasFreshNativeCredits &&
          now - codexCreditAttemptAt >= CODEX_LIVE_TTL_MS) {
        codexCreditAttemptAt = now;
        lastGoodUsage.codexCreditAttemptAt = now;
        const analytics = await readCodexMonthlyCreditUsage({
          codexHome: codexHome(),
          now,
        });
        if (analytics) {
          // Publish immediately: the route may still be waiting for Claude, and
          // a subsequent poll must see this success before usage.json is saved.
          codexAnalyticsCredits = analytics;
          creditCandidates.push(analytics);
        }
      }
      // Each source is a complete credit snapshot: never attach a cached cap or
      // percentage to a newer analytics total.
      creditCandidates.sort((a, b) => Number(b.fetchedAt || 0) - Number(a.fetchedAt || 0));
      const credits = creditCandidates[0] ?? null;
      if (!windows && !credits) return null;
      return {
        ...(windows ?? { fiveHour: null, weekly: null }),
        ...(credits ? { credits } : {}),
      };
    } catch {
      return null;
    }
  }

  // --- Claude API cost (Admin cost report) --------------------------------------
  // Month-to-date API spend for the org, shown as a second column in the claude
  // usage box. Needs an Admin API key (sk-ant-admin..., Console → Settings →
  // Admin keys) in ANTHROPIC_ADMIN_KEY (.env.local), and the anthropicAdminCost feature
  // on (its default); without one the widget just omits the cost column. The cost report returns amounts in CENTS as decimal
  // strings, grouped per workspace — the default workspace is workspace_id null.
  // ANTHROPIC_COST_WORKSPACE_ID picks which workspace's share to show under the
  // org total (default: the default workspace). COST_API_BASE is a test seam.
  const COST_API_BASE = readRow("usage.costApiBase");
  const COST_MAX_PAGES = 6;

  function costMonth(date) {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
  }

  function sumCostCents(buckets, workspaceId) {
    let total = 0;
    let workspace = 0;
    for (const bucket of buckets) {
      for (const item of bucket?.results ?? []) {
        const cents = Number(item?.amount);
        if (!Number.isFinite(cents)) continue;
        total += cents;
        if ((item?.workspace_id ?? null) === workspaceId) workspace += cents;
      }
    }
    return { total, workspace };
  }

  async function readClaudeCost() {
    const adminKey = features.anthropicAdminCost ? secrets?.get("anthropic.adminKey") : "";
    if (!adminKey) return null;
    const workspaceId = secrets.get("anthropic.costWorkspaceId") || null;
    const now = new Date();
    const monthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    ).toISOString();
    try {
      const buckets = [];
      let page = null;
      for (let i = 0; i < COST_MAX_PAGES; i++) {
        const url = new URL("/v1/organizations/cost_report", COST_API_BASE);
        url.searchParams.set("starting_at", monthStart);
        url.searchParams.set("bucket_width", "1d");
        url.searchParams.set("limit", "31");
        url.searchParams.append("group_by[]", "workspace_id");
        if (page) url.searchParams.set("page", page);
        const resp = await fetch(url, {
          headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01" },
          signal: AbortSignal.timeout(10000),
        });
        if (!resp.ok) return null;
        const payload = await resp.json();
        buckets.push(...(payload?.data ?? []));
        if (!payload?.has_more || !payload?.next_page) break;
        page = payload.next_page;
      }
      const { total, workspace } = sumCostCents(buckets, workspaceId);
      return {
        total: Math.round(total) / 100,
        workspace: Math.round(workspace) / 100,
        currency: "USD",
        month: costMonth(now),
      };
    } catch {
      return null;
    }
  }

  // Month-to-date is only meaningful within the month it was fetched in — don't
  // let a cached/persisted total from last month linger into the new one.
  function expireClaudeCost(cost, now) {
    if (!cost || cost.month !== costMonth(new Date(now))) return null;
    return cost;
  }

  // Window expiry + cost merge applied on the way out, so cached and persisted
  // snapshots get the same treatment as fresh ones. Claude's windows show only
  // while the claudeOauth feature is on and Cursor only while cursor is, a
  // persisted last-good snapshot included; the Claude cost line (the Admin API
  // key, no Keychain) shows either way while anthropicAdminCost is on.
  function serveUsagePayload(data, now) {
    const claude = features.claudeOauth ? expireUsage(data.claude, now, true) : null;
    const cost = features.anthropicAdminCost ? expireClaudeCost(data.claudeCost, now) : null;
    return {
      claude:
        claude || cost
          ? { ...(claude ?? { fiveHour: null, weekly: null }), cost }
          : null,
      codex: features.codex ? expireUsage(data.codex, now) : null,
      cursor: features.cursor ? expireUsage(data.cursor, now) : null,
    };
  }

  let usageInFlight = null;

  // The cold-cache fan-out, shared by concurrent widget polls (single-flight,
  // mirroring readCodexUsage): readClaudeUsage hits the rate-limited shared token,
  // so a burst of tabs must not each issue it. Writes the cache + returns `data`.
  // The Claude and Cursor reads (each a Keychain token sent upstream) run only
  // while their features are on.
  async function refreshUsage(now) {
    const before = JSON.stringify(lastGoodUsage);
    const epoch = anthropicEpoch;
    const [claudeRead, codex, fetchedCost, cursor] = await Promise.all([
      features.claudeOauth ? readClaudeUsage() : null,
      features.codex ? readCodexUsage() : null,
      readClaudeCost(),
      features.cursor ? readCursorUsage({ env: cursorEnv(), execFileImpl }) : null,
    ]);
    const claudeUnconfigured = claudeRead === NO_CLAUDE_TOKEN;
    const claude = claudeUnconfigured ? null : claudeRead;
    // A cost read with a key a Disconnect removed meanwhile is dropped.
    const claudeCost = epoch === anthropicEpoch ? fetchedCost : null;
    if (claude) lastGoodUsage.claude = claude;
    if (codex) lastGoodUsage.codex = codex;
    if (claudeCost) lastGoodUsage.claudeCost = claudeCost;
    if (cursor) lastGoodUsage.cursor = cursor;
    if (JSON.stringify(lastGoodUsage) !== before) saveLastGoodUsage();
    // Fall back to the last good value so a rate-limited/failed fetch keeps the
    // widget populated rather than dropping a provider entirely. The cache keeps
    // raw boundaries; windows are expired on the way out so a boundary that
    // elapses mid-TTL doesn't get served as a live countdown.
    const data = {
      claude: features.claudeOauth ? claude ?? lastGoodUsage.claude : null,
      codex: features.codex ? codex ?? lastGoodUsage.codex : null,
      claudeCost: claudeCost ?? lastGoodUsage.claudeCost,
      cursor: features.cursor ? cursor ?? lastGoodUsage.cursor : null,
    };
    // Hold a full success longer; retry sooner when a CONFIGURED provider came
    // back empty. Codex/cost/cursor that aren't installed are a permanent null,
    // not a transient miss — pinning the 60s retry TTL for them would hammer the
    // rate-limited Claude OAuth endpoint forever. So a null codex only shortens
    // the TTL when codex is actually installed (codexPath resolved and exists, its
    // feature on), and a null Claude only when its read is on and a token was
    // there: disabled or signed out (5.27), the 5-minute TTL holds, so a
    // signed-out machine no longer runs `security` once a minute; a failed
    // token read (a locked Keychain) still retries at 60s.
    const codexConfigured = features.codex && Boolean(codexPath) && fsSync.existsSync(codexPath);
    const ttl = (claude || claudeUnconfigured || !features.claudeOauth) && (codex || !codexConfigured)
      ? USAGE_CACHE_TTL_MS
      : USAGE_RETRY_TTL_MS;
    usageCache = { at: now, ttl, data };
    return data;
  }

  // GET /api/usage.
  async function route(_req, res) {
    load();
    const now = Date.now();
    if (usageCache.data && now - usageCache.at < usageCache.ttl) {
      res.json(serveUsagePayload(usageCache.data, now));
      return;
    }
    if (!usageInFlight) {
      usageInFlight = refreshUsage(now);
      usageInFlight.finally(() => {
        usageInFlight = null;
      });
    }
    const data = await usageInFlight;
    res.json(serveUsagePayload(data, now));
  }

  // The anthropic Disconnect (server.js purgeIntegration, through the
  // usage.claudeCost service): a cost read in flight is dropped, the cost line
  // and the cache go, and usage.json is rewritten (false: not written).
  function forgetClaudeCost() {
    load();
    anthropicEpoch += 1;
    lastGoodUsage.claudeCost = null;
    usageCache = { at: 0, ttl: USAGE_CACHE_TTL_MS, data: null };
    return saveLastGoodUsage();
  }

  // The cursor reader's rows by their REPORT_VIEWER_ names, as config.js's
  // envWithRows handed them to it before 3.9.
  function cursorEnv() {
    const env = {};
    for (const [name, key] of [
      ["REPORT_VIEWER_CURSOR_USAGE_FIXTURE", "integrations.cursorUsage.fixture"],
      ["REPORT_VIEWER_CURSOR_USAGE_API_BASE", "integrations.cursorUsage.apiBase"],
      ["REPORT_VIEWER_CURSOR_STATE_DB", "integrations.cursorUsage.stateDb"],
    ]) {
      const value = readRow(key);
      if (value) env[name] = String(value);
    }
    return env;
  }

  return {
    route,
    load,
    forgetClaudeCost,
    readOnly: () => {
      load();
      return usageStateReadOnly;
    },
  };
}
