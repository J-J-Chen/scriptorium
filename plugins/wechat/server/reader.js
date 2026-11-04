// @ts-check
// plugins/wechat/server/reader.js — the read-only unread count behind the
// WeChat chip (phase 3 increment 3.7; wechat-reader.js at the root until then).
// register() (index.js) hands it the platform adapter as execFileImpl; the bare
// execFile default is what the probes inject around.
//
// WeChat for Mac (4.x) encrypts every local database (SQLCipher; the key lives
// only in the app's memory), so unlike WhatsApp there is no chat store to read.
// The one signal WeChat publishes in the clear is its Dock badge, the unread
// count it shows for itself, which Launch Services reports through
// `lsappinfo -all info -only pid -only StatusLabel com.tencent.xinWeChat`. That
// needs no permission (no Full Disk Access, no Accessibility), decrypts nothing,
// sends no traffic, and carries no chat name or message text. The count is
// whatever WeChat badges; which chats it includes (muted ones, say) is WeChat's
// call.
//
// lsappinfo output, per macOS version:
//   macOS 26.7.1 (2026-10-07), `info -only …`: one `"key"=value` line per key,
//   in the -only order.
//     running, no badge  -> "pid"=4610\n"StatusLabel"={ "label"="" } (WeChat
//                           4.1.15); other apps print [ NULL ] (never badged)
//                           or { "label"=kCFNULL } (a chat app that cleared its badge)
//     running, badge     -> { "label"="5" }; Slack shows "•".
//   macOS 27.0.1 (2026-10-08): `info -only …` ignores -only in its default
//   summary mode and prints the summary record with every field [ NULL ] (and
//   an unquoted `pid = 13183`), so a badge can't be read from it. The global
//   -all restores the filter; it must precede `info` (after it, it is read as
//   the app to look up). Each record is then ONE dict line, keys sorted
//   whatever the -only order, followed by a "---" line:
//     running, no badge  -> { "LSASN"=ASN:0x0-0x9d09d:, "StatusLabel"={
//                           "label"="" }, "pid"=13183 } (WeChat 4.1.15)
//     running, badge     -> "StatusLabel"={ "label"="24" } (Notion); Slack "•"
//     never badged       -> no StatusLabel key at all (Finder)
//   Badge text prints verbatim, `"` and `\` unescaped (Dock badges set from
//   JXA): `5"` unbalances the quotes (format), but `5" "x` reads as 5. WeChat
//   badges digits, so nothing guards that. Several targets in one call print a
//   record each (the reader sends one; 2+ records are format).
//   What -all prints on 26.x was not observed, so the parser takes both shapes.
//   Both versions:
//     not running        -> "" (exit 0)
//     2+ instances       -> "" for the bundle id, exactly like "not running"
//                           (Open and Save Panel Service on 26.7.1, the AutoFill
//                           helper on 27.0.1), so an empty read asks
//                           `lsappinfo find` and reads each instance.
//   WeChat's own badge text was not observed yet ("99+" is an assumption).
//
// States (an unreadable badge never reads as "nothing unread"):
//   ok      — WeChat is running; countKind/count = its badge (none = 0 unread).
//   stale   — WeChat isn't running: it has no badge, and nothing new can reach
//             the Mac. The API says so; the chip hides (2026-10-08: a
//             closed WeChat is no notification).
//   error   — lsappinfo keeps failing (read), or its output no longer parses
//             (format: a macOS update changed it; better than a wrong 0).
//   absent  — WeChat isn't installed here.

import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);

export const WECHAT_BUNDLE_ID = "com.tencent.xinWeChat";
const READ_ERROR_STREAK = 3;
const FRESH_FLOOR_MS = 1000;
const DEFAULT_APP_PATHS = [
  "/Applications/WeChat.app",
  path.join(os.homedir(), "Applications", "WeChat.app"),
];

// Badge text -> { kind, count }. kind: "none" (no badge / 0), "exact",
// "atLeast" (a capped "99+"), or "dot" (a mark with no number, such as "•").
export function parseBadgeLabel(label) {
  const text = typeof label === "string" ? label.trim() : "";
  if (!text) return { kind: "none", count: 0 };
  if (/^\d{1,6}$/.test(text)) {
    const n = Number(text);
    return n > 0 ? { kind: "exact", count: n } : { kind: "none", count: 0 };
  }
  const capped = /^(\d{1,6})\+$/.exec(text);
  if (capped && Number(capped[1]) > 0) return { kind: "atLeast", count: Number(capped[1]) };
  return { kind: "dot", count: null };
}

const ENTRY_RE = /^"([^"]+)"\s*=\s*(.*)$/;
const RECORD_SEPARATOR_RE = /^[ \t]*---[ \t]*$/m;
const LABEL_RE = /^\{.*?"label"\s*=\s*"((?:[^"\\]|\\.)*)".*\}\s*$/;
const NULL_LABEL_RE = /^\{.*?"label"\s*=\s*kCFNULL\b.*\}\s*$/;
const NULL_RE = /^\[\s*NULL\s*\]\s*$/;
const ASN_RE = /ASN:0x[0-9a-f]+-0x[0-9a-f]+/gi;
// Instances read when WeChat runs more than once (a second account).
const MAX_INSTANCES = 4;

// A dict body -> its top-level entries (split at commas outside quotes and
// nested braces), or null when the quotes/braces don't balance.
function splitDictBody(body) {
  const entries = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quoted) {
      if (ch === "\\") i += 1;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === "," && depth === 0) {
      entries.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (quoted || depth !== 0) return null;
  entries.push(body.slice(start));
  return entries;
}

// stdout -> the `"key"=value` entries of its ONE record, or null. Takes the
// macOS 27 dict line (`{ "k"=v, … }`, then "---") and the macOS 26.7.1 lines
// (one `"k"=v` per line). 2+ records (a second "---"-separated record, or a key
// seen twice) are null: which one is WeChat is unknown, so never pick or sum.
function recordEntries(text) {
  const records = text.split(RECORD_SEPARATOR_RE).map((record) => record.trim()).filter(Boolean);
  if (records.length !== 1) return null;
  const [record] = records;
  let entries = record.split("\n");
  if (record.startsWith("{")) {
    const dict = /^\{([^\n]*)\}$/.exec(record);
    entries = dict ? splitDictBody(dict[1]) : null;
    if (!entries) return null;
  }
  const fields = new Map();
  for (const entry of entries.map((e) => e.trim()).filter(Boolean)) {
    const kv = ENTRY_RE.exec(entry);
    if (!kv || fields.has(kv[1])) return null;
    fields.set(kv[1], kv[2].trim());
  }
  return fields;
}

// lsappinfo stdout -> { running, label }, or null when the output has a shape
// this parser doesn't know (the macOS 27 summary record among them: its
// unquoted `pid = N` is no "pid" key, and its leading [ NULL ] no StatusLabel).
export function parseLsappinfo(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return { running: false, label: null };
  const fields = recordEntries(text);
  if (!fields || !/^\d+$/.test(fields.get("pid") ?? "")) return null;
  // No StatusLabel key at all reads as "never badged".
  if (!fields.has("StatusLabel")) return { running: true, label: null };
  const value = fields.get("StatusLabel");
  if (NULL_RE.test(value) || NULL_LABEL_RE.test(value)) return { running: true, label: null };
  const label = LABEL_RE.exec(value);
  if (!label) return null;
  return { running: true, label: label[1].replace(/\\(.)/g, "$1") };
}

// `lsappinfo find bundleid=…` stdout -> the running instances' ASNs.
export function parseFindAsns(stdout) {
  return [...new Set(String(stdout ?? "").match(ASN_RE) || [])];
}

// Several instances' badges -> one: numbers add up, and a capped or numberless
// badge beside them makes the total a lower bound.
export function combineBadges(badges) {
  let total = 0;
  let lowerBound = false;
  let dot = false;
  for (const badge of badges) {
    if (badge.kind === "exact" || badge.kind === "atLeast") total += badge.count;
    if (badge.kind === "atLeast") lowerBound = true;
    if (badge.kind === "dot") dot = true;
  }
  if (total > 0) return { kind: lowerBound || dot ? "atLeast" : "exact", count: total };
  return dot ? { kind: "dot", count: null } : { kind: "none", count: 0 };
}

function errorText(error) {
  return String(error?.stderr || error?.message || error || "").trim();
}

export function createWechatReader({
  appPaths = DEFAULT_APP_PATHS,
  execFileImpl = execFileAsync,
  statFile = (file) => fs.stat(file),
  now = Date.now,
  ttlMs = 5000,
  log = console,
} = {}) {
  let snapshot = null;
  let inflight = null;
  let readFailures = 0;

  async function installed() {
    for (const appPath of appPaths) {
      try {
        await statFile(appPath);
        return true;
      } catch (error) {
        // Only a definite "not there" counts as absent; any other stat failure
        // reports installed-but-closed (stale) rather than claiming absent.
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return true;
      }
    }
    return false;
  }

  function publish(next) {
    snapshot = { ...next, checkedAt: now() };
    return snapshot;
  }

  function failure(kind, detail) {
    return publish({ state: "error", error: { kind, detail }, appRunning: null, countKind: "none", count: 0 });
  }

  async function lsappinfo(args) {
    const { stdout } = await execFileImpl("lsappinfo", args, { timeout: 2000, maxBuffer: 64 * 1024 });
    return stdout;
  }

  // -all first: without it macOS 27 ignores -only (see the header).
  const infoArgs = (target) => ["-all", "info", "-only", "pid", "-only", "StatusLabel", target];

  // -> { running, badge } or null (an output shape this parser doesn't know).
  // One call when WeChat runs once; an empty answer (closed, or 2+ instances)
  // costs a `find` plus one call per instance.
  async function readBadge() {
    const single = parseLsappinfo(await lsappinfo(infoArgs(WECHAT_BUNDLE_ID)));
    if (!single) return null;
    if (single.running) return { running: true, badge: parseBadgeLabel(single.label) };
    const asns = parseFindAsns(await lsappinfo(["find", `bundleid=${WECHAT_BUNDLE_ID}`]));
    const badges = [];
    for (const asn of asns.slice(0, MAX_INSTANCES)) {
      const instance = parseLsappinfo(await lsappinfo(infoArgs(asn)));
      if (!instance) return null;
      // An instance that quit between the calls prints nothing: skip it.
      if (instance.running) badges.push(parseBadgeLabel(instance.label));
    }
    // Listed by find yet empty on every read also lands on closed (hidden chip):
    // the quit race, but equally an lsappinfo that one day prints "" for a
    // running WeChat, which would then hide the chip rather than turn it red.
    return badges.length ? { running: true, badge: combineBadges(badges) } : { running: false, badge: null };
  }

  async function readOnce() {
    let parsed;
    try {
      parsed = await readBadge();
    } catch (error) {
      readFailures += 1;
      log.warn?.(`wechat badge read failed (${readFailures}): ${errorText(error).slice(0, 200)}`);
      if (readFailures >= READ_ERROR_STREAK) {
        return failure("read", "Reading WeChat's Dock badge keeps failing");
      }
      // Transient: keep showing what the last read saw until the streak trips.
      if (snapshot) return publish({ ...snapshot });
      return publish({ state: "ok", error: null, appRunning: null, countKind: "none", count: 0 });
    }
    readFailures = 0;
    if (!parsed) return failure("format", "macOS changed how it reports WeChat's Dock badge");
    if (parsed.running) {
      const { kind, count } = parsed.badge;
      return publish({ state: "ok", error: null, appRunning: true, countKind: kind, count });
    }
    const state = (await installed()) ? "stale" : "absent";
    return publish({ state, error: null, appRunning: false, countKind: "none", count: 0 });
  }

  // Single-flight, TTL-cached. `fresh` (window focus, a click) still honours a
  // 1s floor so a burst of tabs can't fan out into a burst of lsappinfo calls.
  function read({ fresh = false } = {}) {
    if (inflight) return inflight;
    const age = snapshot ? now() - snapshot.checkedAt : Infinity;
    if (age < (fresh ? FRESH_FLOOR_MS : ttlMs)) return Promise.resolve(snapshot);
    inflight = readOnce()
      .catch((error) => {
        log.warn?.(`wechat read crashed: ${error?.message || error}`);
        return failure("read", "Reading WeChat's Dock badge failed");
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  return { read };
}

// Probe seam (REPORT_VIEWER_WECHAT_FIXTURE): a JSON file standing in for
// lsappinfo and the app bundle, re-read on every call so a probe can change
// state mid-run: { installed = true, running = true, label = null,
// instances, fail = false, stdout }. `instances` (an array of labels) runs
// WeChat more than once, which empties the bundle-id read like the real
// lsappinfo; `fail` makes lsappinfo exit 1; `stdout` replaces the bundle-id
// read's output verbatim (for unknown shapes). An `-all info` read prints what
// macOS 27 prints for it: one dict line + "---", the label unescaped, and no
// StatusLabel key for a never-badged (label null) instance.
export function wechatFixtureSource(fixturePath) {
  const readFixture = async () => JSON.parse(await fs.readFile(fixturePath, "utf8"));
  return {
    appPaths: ["fixture:WeChat.app"],
    statFile: async () => {
      const fx = await readFixture();
      if (fx.installed === false) throw Object.assign(new Error("not installed"), { code: "ENOENT" });
      return {};
    },
    execFileImpl: async (_cmd, args) => {
      const fx = await readFixture();
      if (fx.fail) throw Object.assign(new Error("lsappinfo failed"), { code: 1, stderr: "fixture failure" });
      const labels = Array.isArray(fx.instances) ? fx.instances : fx.running === false ? [] : [fx.label ?? null];
      const asn = (i) => `ASN:0x0-0x${(0x4240 + i).toString(16)}`;
      const info = (i) => {
        const status = typeof labels[i] === "string" ? `"StatusLabel"={ "label"="${labels[i]}" }, ` : "";
        return `{ "LSASN"=${asn(i)}:, ${status}"pid"=${4240 + i} }\n---\n`;
      };
      if (args[0] === "find") {
        return { stdout: `${labels.map((_, i) => `${asn(i)}-"WeChat":`).join(" ")}\n`, stderr: "" };
      }
      const target = args.at(-1);
      if (target === WECHAT_BUNDLE_ID) {
        if (typeof fx.stdout === "string") return { stdout: fx.stdout, stderr: "" };
        return { stdout: labels.length === 1 ? info(0) : "", stderr: "" };
      }
      const i = labels.findIndex((_, k) => asn(k) === target);
      return { stdout: i >= 0 ? info(i) : "", stderr: "" };
    },
  };
}

// The chip's one action: bring WeChat forward. `logPath` (probe seam) records
// the argv instead of launching anything.
export async function openWechat({ execFileImpl = execFileAsync, logPath = "" } = {}) {
  const argv = ["-b", WECHAT_BUNDLE_ID];
  if (logPath) {
    await fs.appendFile(logPath, `${JSON.stringify(argv)}\n`);
    return;
  }
  await execFileImpl("open", argv, { timeout: 5000 });
}
