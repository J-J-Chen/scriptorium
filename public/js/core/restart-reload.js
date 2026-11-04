// core/restart-reload.js — import-free leaf behind the requests console's
// "Restart server" button (plugins/requests/client/requests.js
// restartServer). After asking the live server to restart, the button waits
// for a DIFFERENT boot to answer /api/config, then reloads the page only if the
// code it loaded is out of date;
// otherwise the page stays and its sockets reconnect on their own (each terminal
// still replays its snapshot: a kept page saves the reload, not the replay).
//
//   pinPageConfig(config) / pinnedPageConfig(): the /api/config this page booted
//     with (app.js). First pin wins and is never refreshed: the reload decision
//     is about the code THIS page loaded, whatever later restarts it survived.
//   shouldReloadAfterRestart(pageConfig, newConfig): pure; reload unless every
//     field but the per-boot ones (bootId, build) is equal (assetVersion = public/, shared/ and
//     the vendored package versions; plus the FE flags tasks/whatsapp/wechat/
//     webglTerminals and the xterm depth terminalScrollback, which the page
//     reads from its boot copy).
//   waitForNewBoot(opts): sequential no-store polls until a bootId other than
//     the dying server's answers. The old process answers until it exits and a
//     draining one answers 503, so neither can end the wait.
//   restartWaitOutcome(result, opts): pure; what the button does with that
//     wait's result (stay, reload, offer a reload, or report giving up).
//   setButtonRestartPending(bool, {bootId}) / buttonRestartPending(bootId):
//     the button's flow brackets itself (calls nest), so the stale-FE banner
//     (update-banner.js, 5.9) never doubles it; a boot id the flow ended on
//     stays the button's after it.
//   markAutoReloaded() / geometryClaimsHeld() / onGeometryClaimsReleased(fn):
//     a hidden page update-banner.js reloads sets sessionStorage
//     "app:auto-reloaded"; the page booted with it sends no geometry claim
//     (terminals.js, the Reviews terminal) until it is first visible.

// /api/config fields that are reload-neutral: they differ between two boots of
// the same FE code. bootId changes on every boot; build ({version, sha, dirty},
// 5.8) changes with a server-only commit, which leaves the page's code current,
// so the Restart button must not reload for it (assetVersion covers the FE).
// Any other field that changes per boot must join this set, or every restart
// reloads.
const PER_BOOT_CONFIG_FIELDS = new Set(["bootId", "build"]);

let pinnedConfig = null;

export function pinPageConfig(config) {
  if (pinnedConfig || !config || typeof config !== "object") return;
  try {
    pinnedConfig = Object.freeze(JSON.parse(JSON.stringify(config)));
  } catch {
    // Unserializable: leave it unpinned, which reloads (the safe direction).
  }
}

export function pinnedPageConfig() {
  return pinnedConfig;
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// JSON with sorted object keys, so equal values compare equal whatever their
// key order.
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return value === undefined ? "undefined" : JSON.stringify(value);
}

export function shouldReloadAfterRestart(pageConfig, newConfig) {
  if (!isRecord(pageConfig) || !isRecord(newConfig)) return true;
  // No fingerprint on either side (a server from before it, a failed boot
  // fetch): nothing proves the page current.
  for (const config of [pageConfig, newConfig]) {
    if (typeof config.assetVersion !== "string" || !config.assetVersion) return true;
  }
  const keys = new Set([...Object.keys(pageConfig), ...Object.keys(newConfig)]);
  for (const key of keys) {
    if (PER_BOOT_CONFIG_FIELDS.has(key)) continue;
    if (stableJson(pageConfig[key]) !== stableJson(newConfig[key])) return true;
  }
  return false;
}

// One /api/config read: the parsed body, or null for anything else (refused,
// timed out, a 503 from a draining server, a non-JSON body).
async function fetchConfigOnce(timeoutMs) {
  try {
    const res = await fetch("/api/config", {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Resolves { config } once a new boot answers, { cancelled: true } when
// isCancelled() turns true (a newer restart took over), or { timedOut: true,
// oldServerAnswering } after giveUpAfterMs. One request in flight at a time. At slowAfterMs, onSlow
// fires once ({ oldServerAnswering }: whether the last answer still came from the
// baseline boot, i.e. the restart never happened) and polling slows down but
// continues. A null baseline accepts the first boot that answers with an id.
export async function waitForNewBoot({
  baselineBootId = null,
  fetchConfig = fetchConfigOnce,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  intervalMs = 250,
  slowAfterMs = 30000,
  slowIntervalMs = 2000,
  giveUpAfterMs = 15 * 60 * 1000,
  requestTimeoutMs = 3000,
  onSlow = () => {},
  isCancelled = () => false,
} = {}) {
  const started = now();
  let slowNotified = false;
  let oldServerAnswering = false;
  for (;;) {
    if (isCancelled()) return { cancelled: true };
    let config = null;
    try {
      config = await fetchConfig(requestTimeoutMs);
    } catch {
      config = null;
    }
    if (isCancelled()) return { cancelled: true };
    const bootId = isRecord(config) && typeof config.bootId === "string" ? config.bootId : "";
    if (bootId && bootId !== baselineBootId) return { config };
    oldServerAnswering = Boolean(bootId);
    const elapsed = now() - started;
    if (elapsed >= giveUpAfterMs) return { timedOut: true, oldServerAnswering };
    if (elapsed >= slowAfterMs && !slowNotified) {
      slowNotified = true;
      try {
        onSlow({ oldServerAnswering });
      } catch {
        // A UI callback must not end the wait.
      }
    }
    await sleep(elapsed >= slowAfterMs ? slowIntervalMs : intervalMs);
  }
}

// The Restart button's next step once waitForNewBoot resolves:
//   "cancelled"    a newer click owns the button; do nothing.
//   "gave-up"      no new boot answered in time; say so, loudly.
//   "stay"         the new boot serves this page's code and flags.
//   "reload"       the page's code is out of date; reload now.
//   "offer-reload" out of date, but the wait passed its slow mark, where the
//                  button gave up on it and re-enabled. A reload that lands
//                  minutes after the click could discard what was typed since,
//                  so the page offers it instead.
export function restartWaitOutcome(result, { pageConfig = null, slowFired = false } = {}) {
  if (!isRecord(result) || result.cancelled) return "cancelled";
  if (!isRecord(result.config)) return "gave-up";
  if (!shouldReloadAfterRestart(pageConfig, result.config)) return "stay";
  return slowFired ? "offer-reload" : "reload";
}

// --- the Restart button's own flow (5.9) ----------------------------------------
let buttonRestartDepth = 0;
const buttonBootIds = [];
const BUTTON_BOOT_IDS_MAX = 8;

export function setButtonRestartPending(pending, { bootId = null } = {}) {
  buttonRestartDepth = pending ? buttonRestartDepth + 1 : Math.max(0, buttonRestartDepth - 1);
  if (typeof bootId === "string" && bootId && !buttonBootIds.includes(bootId)) {
    buttonBootIds.push(bootId);
    if (buttonBootIds.length > BUTTON_BOOT_IDS_MAX) buttonBootIds.shift();
  }
}

// True while a button flow runs, or for a boot one ended on (it already
// reloaded, kept or offered to reload the page for that boot).
export function buttonRestartPending(bootId = null) {
  return buttonRestartDepth > 0 || (typeof bootId === "string" && buttonBootIds.includes(bootId));
}

// --- no geometry claim from an auto-reloaded hidden page (5.9) --------------------
const AUTO_RELOADED_KEY = "app:auto-reloaded";
let geometryHeld = null; // null until first asked: read once per page
const geometryReleaseListeners = new Set();

function sessionStore() {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null; // storage blocked
  }
}

export function markAutoReloaded() {
  try {
    sessionStore()?.setItem(AUTO_RELOADED_KEY, String(Date.now()));
  } catch {
    // Storage full or blocked: the reloaded page claims as any page would.
  }
}

function clearAutoReloaded() {
  try {
    sessionStore()?.removeItem(AUTO_RELOADED_KEY);
  } catch {
    // Blocked: nothing was stored either.
  }
}

// True from the boot of a page update-banner.js reloaded while hidden until its
// first visibilitychange to visible: no {resize, fit:1}, bare resize or
// restoration claim, so a throttled hidden tab never reshapes a pty. Read once,
// lazily (a Node import touches no storage); a flagged page that boots visible
// clears the flag at once.
export function geometryClaimsHeld() {
  if (geometryHeld === null) initGeometryHold();
  return geometryHeld;
}

// fn() runs once the hold ends (the page turned visible).
export function onGeometryClaimsReleased(fn) {
  if (typeof fn !== "function") return () => {};
  geometryReleaseListeners.add(fn);
  return () => geometryReleaseListeners.delete(fn);
}

function initGeometryHold() {
  geometryHeld = false;
  let flagged;
  try {
    flagged = sessionStore()?.getItem(AUTO_RELOADED_KEY) != null;
  } catch {
    flagged = false; // storage blocked: nothing was stored either
  }
  if (!flagged || typeof document === "undefined") return;
  if (document.visibilityState === "visible") {
    clearAutoReloaded();
    return;
  }
  geometryHeld = true;
  const onVisibility = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", onVisibility);
    geometryHeld = false;
    clearAutoReloaded();
    for (const fn of [...geometryReleaseListeners]) {
      try {
        fn();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
}
