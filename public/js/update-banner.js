// update-banner.js — the stale-FE banner (phase 5 increment 5.9). After ANY
// restart (the Restart button, scripts/server.sh restart, a pull and a
// kickstart, a crash), an open tab kept running the code it loaded. On each
// boot change (core/server-restart.js onServerBootChange) this waits for the
// reconnect queue (restartQueueIdle: the 1012 path runs first, untouched),
// reads /api/config (no-store) and, when the page's code or FE flags are out
// of date (core/restart-reload.js shouldReloadAfterRestart over the page-load
// pin), shows ONE sticky toast, "Scriptorium updated to v<build.version>" ("a
// new build" from a server without `build`), with [Reload] and [Later]. A
// later boot change updates that toast instead of stacking another, and a
// boot serving the page's code again (a rollback) takes it down. A restart the
// Restart button waits on, or ended on, is the button's (buttonRestartPending):
// it reloads, keeps or offers the reload itself.
//
// Hidden-tab auto-reload (/api/config autoReload, SCRIPTORIUM_FE_AUTO_RELOAD:
// on by default, off under the legacy budget preset; a server without the
// field: off) runs only when every check holds at the boot change and again
// after a random 2-10s jitter:
//   - cfg.autoReload === true and document.visibilityState === "hidden";
//   - no draft (autoReloadHold): no textarea, text-like input or
//     [contenteditable] outside .xterm has focus or a value other than its
//     defaultValue (an open Slack message edit sets its value, so it counts),
//     and no [data-draft] element exists (the Reviews settings modal while it
//     has unsaved changes). A field under aria-hidden="true" is
//     no text field (#keyboardSink, the normal-mode focus target) and skipped;
//   - the cancelable window event "app:auto-reload" (detail {bootId,
//     version, holdDraft(label)}) is not preventDefault()ed. A module that
//     keeps a draft outside the DOM calls detail.holdDraft("<label>") (it
//     cancels, and the decision reads "draft" naming the label): Slack's
//     retained composer drafts and open windows' drafts or files
//     (slack-messages-state.js), Linear's compose drafts
//     (linear-issue-compose.js). A plain preventDefault() reads "cancelled";
//   - at the jitter's end only, the server the reload would land on: no
//     restart announced (restartAnnounced) and a no-store /api/config read
//     answering the boot the reload was armed for. A second restart or a
//     crash inside the jitter would leave the tab on the browser's
//     connection-refused page, which runs no app (no reconnect, no banner);
//     instead the banner stays ("restarting", "server-down", "boot-changed")
//     and that server's next boot change decides anew.
// It then sets sessionStorage "app:auto-reloaded" (markAutoReloaded), so the
// reloaded page claims no terminal geometry until it is first visible.
//
// initUpdateBanner() (app.js, at boot). window.__updateBanner is a read-only
// debug surface (probe-update-banner-browser): decisions [{bootId, outcome,
// reason, detail (a draft's "tag#id.class" or holdDraft labels, never its
// text), at}] and pending (an auto-reload armed).
import { onServerBootChange, restartAnnounced, restartQueueIdle } from "./core/server-restart.js";
import {
  buttonRestartPending,
  geometryClaimsHeld,
  markAutoReloaded,
  pinnedPageConfig,
  shouldReloadAfterRestart,
} from "./core/restart-reload.js";
import { apiFetch } from "./core/api.js";
import { dismissToast, showNotification } from "./notifications/toasts.js";

const PRODUCT_NAME = "Scriptorium";
const BANNER_ID = "updateBanner";
const BANNER_BODY = "This page still runs the code it loaded. Reload to use the new one.";
const JITTER_MIN_MS = 2000;
const JITTER_MAX_MS = 10000;
const CONFIG_TIMEOUT_MS = 5000;
const DECISIONS_MAX = 20;
const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password"]);

let generation = 0;
let banner = null;
let autoReloadTimer = null;
const debug = { decisions: [], pending: false };

export function initUpdateBanner() {
  // The auto-reload flag is read now, while the page boots (its terminals
  // connect after this).
  geometryClaimsHeld();
  window.__updateBanner = debug;
  onServerBootChange((bootId) => {
    void handleBootChange(bootId).catch((error) => {
      queueMicrotask(() => {
        throw error;
      });
    });
  });
}

// What keeps a hidden page with autoReload on from reloading itself now, or
// null: {reason: "draft", detail} for a field or [data-draft] (detail
// "tag#id.class") or a module's holdDraft (detail its labels, comma-joined);
// {reason: "cancelled", detail: null} for a plain preventDefault().
export function autoReloadHold(cfg = null) {
  const el = findDraft(document);
  if (el) return { reason: "draft", detail: describe(el) };
  const holders = [];
  const event = new CustomEvent("app:auto-reload", {
    cancelable: true,
    detail: {
      bootId: cfg?.bootId ?? null,
      version: cfg?.build?.version ?? null,
      holdDraft(label) {
        holders.push(String(label || "draft"));
        event.preventDefault();
      },
    },
  });
  if (window.dispatchEvent(event)) return null;
  return holders.length ? { reason: "draft", detail: holders.join(",") } : { reason: "cancelled", detail: null };
}

// The first element that holds a draft, or null.
function findDraft(root) {
  const marked = root.querySelector("[data-draft]");
  if (marked) return marked;
  const active = root.activeElement;
  for (const el of root.querySelectorAll("textarea, input, [contenteditable]")) {
    if (el.closest('.xterm, [aria-hidden="true"]')) continue;
    const tag = el.tagName;
    if (tag === "TEXTAREA" || (tag === "INPUT" && TEXT_INPUT_TYPES.has(el.type))) {
      if (el === active || el.value !== el.defaultValue) return el;
    } else if (tag !== "INPUT" && el.isContentEditable && active && el.contains(active)) {
      return el; // a focused editable region (it has no defaultValue)
    }
  }
  return null;
}

// "tag#id.class" of a draft, for the debug surface (never its text).
function describe(el) {
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/)[0]}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}

function note(bootId, outcome, reason = null, detail = null) {
  debug.decisions.push({ bootId, outcome, reason, detail, at: Date.now() });
  if (debug.decisions.length > DECISIONS_MAX) debug.decisions.shift();
}

async function fetchConfig() {
  try {
    return await apiFetch("/api/config", {
      cache: "no-store",
      signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
      expect: "object",
    });
  } catch {
    return null; // refused or restarting again: the next boot change asks anew
  }
}

async function handleBootChange(bootId) {
  const gen = ++generation;
  cancelAutoReload();
  if (buttonRestartPending(bootId)) {
    note(bootId, "button");
    return;
  }
  await restartQueueIdle();
  if (gen !== generation) return;
  const cfg = await fetchConfig();
  if (gen !== generation) return;
  if (!cfg) {
    note(bootId, "no-config");
    return;
  }
  const served = typeof cfg.bootId === "string" && cfg.bootId ? cfg.bootId : bootId;
  if (buttonRestartPending(bootId) || buttonRestartPending(served)) {
    note(served, "button");
    return;
  }
  if (!shouldReloadAfterRestart(pinnedPageConfig(), cfg)) {
    removeBanner();
    note(served, "current");
    return;
  }
  showBanner(cfg);
  const block = autoReloadBlocker(cfg);
  if (block) {
    note(served, "banner", block.reason, block.detail);
    return;
  }
  note(served, "armed");
  armAutoReload(cfg, served, gen);
}

function versionText(cfg) {
  const version = cfg?.build?.version;
  return typeof version === "string" && version ? `v${version}` : "a new build";
}

// The banner's title for a /api/config answer (5.8's build.version, else the
// neutral copy): exported for probe-update-banner-browser's no-build case.
export function updateBannerTitle(cfg) {
  return `${PRODUCT_NAME} updated to ${versionText(cfg)}`;
}

function showBanner(cfg) {
  const title = updateBannerTitle(cfg);
  if (banner?.isConnected && !banner.classList.contains("dismissing")) {
    const titleEl = banner.querySelector(".toast-title");
    if (titleEl) titleEl.textContent = title;
    return;
  }
  banner = showNotification({
    title,
    body: BANNER_BODY,
    kind: "work",
    sticky: true,
    actions: [
      { label: "Reload", primary: true, onClick: () => window.location.reload() },
      { label: "Later", keepFocus: true },
    ],
  });
  if (banner) banner.id = BANNER_ID;
}

function removeBanner() {
  if (banner?.isConnected) dismissToast(banner);
  banner = null;
}

// Why the page may not reload itself now, as {reason, detail} (null: it may).
function autoReloadBlocker(cfg) {
  if (cfg?.autoReload !== true) return { reason: "setting-off", detail: null };
  if (document.visibilityState !== "hidden") return { reason: "visible", detail: null };
  return autoReloadHold(cfg);
}

function armAutoReload(cfg, bootId, gen) {
  const delay = JITTER_MIN_MS + Math.floor(Math.random() * (JITTER_MAX_MS - JITTER_MIN_MS + 1));
  debug.pending = true;
  autoReloadTimer = setTimeout(() => {
    autoReloadTimer = null;
    void fireAutoReload(cfg, bootId, gen).catch((error) => {
      queueMicrotask(() => {
        throw error;
      });
    });
  }, delay);
}

// The jitter is over: the page's checks, then the server's, then the page's
// again (its focus or visibility may have moved during the read).
async function fireAutoReload(cfg, bootId, gen) {
  if (gen !== generation) return;
  let block = autoReloadBlocker(cfg) || (await serverBlocker(bootId));
  if (gen !== generation) return; // a newer boot change owns the page now
  if (!block) block = autoReloadBlocker(cfg);
  debug.pending = false;
  if (block) {
    note(bootId, "banner", block.reason, block.detail);
    return;
  }
  note(bootId, "auto-reload");
  markAutoReloaded();
  window.location.reload();
}

// Why the server is not one to reload into, as {reason, detail} (null: it is
// up and still the boot the reload was armed for).
async function serverBlocker(bootId) {
  const restarting = { reason: "restarting", detail: null };
  if (restartAnnounced()) return restarting;
  const now = await fetchConfig();
  if (restartAnnounced()) return restarting;
  if (!now) return { reason: "server-down", detail: null };
  if (now.bootId !== bootId) return { reason: "boot-changed", detail: null };
  return null;
}

function cancelAutoReload() {
  clearTimeout(autoReloadTimer);
  autoReloadTimer = null;
  debug.pending = false;
}
