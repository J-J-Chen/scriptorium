// linear-client.js — shared Linear FE client. One
// openInLinearApp for the top-bar widget, the Inbox and the Plan overlays, and
// ONE issue-detail cache so a ticket loaded in the Inbox is not refetched by the
// Plan (and vice versa).

// Shared issue-detail cache keyed by UPPERCASE identifier. Entry shape:
// { loading, error, detail, inflight, writes, generation, fetchedAt,
// notifiedThrough, readSeq, appliedSeq, inflightCovers } — the same shape the
// Inbox and Plan render paths already read (writes/generation are the write
// fence below; fetchedAt/notifiedThrough say how fresh the detail is;
// readSeq/appliedSeq keep an older read from landing over a newer one;
// inflightCovers is the notification mark the read in flight will cover).
// linearIssueEntry is the read accessor; forget* evict.
const issueCache = new Map();

// A ticket shown again (a surface passes `revalidate`) is reread once its
// detail is older than this, so a quick j/k back and forth doesn't refetch on
// every step.
export const LINEAR_ISSUE_REVALIDATE_MS = 10_000;

// Should a cached ticket be reread before it is shown? Pure.
// notifiedAt: the newest notification activity the caller knows on the ticket
// (Linear's clock, ISO). A detail whose read did not cover that mark may
// predate the activity (a new comment, a reaction, a status change). The mark
// is compared with the mark the last read covered, never with this browser's
// clock, so clock skew can't hide an update.
// revalidate: the user is looking at the ticket again; reread a detail older
// than LINEAR_ISSUE_REVALIDATE_MS.
export function linearIssueNeedsReread(
  entry,
  { notifiedAt = "", revalidate = false, now = Date.now() } = {},
) {
  if (!entry?.detail) return false;
  const mark = Date.parse(notifiedAt || "");
  if (Number.isFinite(mark)) {
    const covered = Date.parse(entry.notifiedThrough || "");
    if (!Number.isFinite(covered) || mark > covered) return true;
  }
  return Boolean(revalidate) && !(now - (entry.fetchedAt || 0) < LINEAR_ISSUE_REVALIDATE_MS);
}

function laterMark(a, b) {
  const am = Date.parse(a || "");
  const bm = Date.parse(b || "");
  if (!Number.isFinite(bm)) return Number.isFinite(am) ? a : "";
  if (!Number.isFinite(am)) return b;
  return bm > am ? b : a;
}

export function linearIssueEntry(identifier) {
  return issueCache.get(String(identifier || "").toUpperCase());
}

export function forgetLinearIssue(identifier) {
  issueCache.delete(String(identifier || "").toUpperCase());
}

export function forgetAllLinearIssues() {
  issueCache.clear();
}

// A local write to a ticket (a reaction) fences the loader: a GET that was in
// flight when the write began, or that lands while any write is pending, was
// read before the write and would undo its optimistic state, so it is dropped.
// The writer reloads (force) once it settles. Returns the end-of-write call.
export function beginLinearIssueWrite(identifier) {
  const cache = issueCache.get(String(identifier || "").toUpperCase());
  if (!cache) return () => {};
  cache.writes = (cache.writes || 0) + 1;
  cache.generation = (cache.generation || 0) + 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    cache.writes = Math.max(0, (cache.writes || 0) - 1);
    cache.generation = (cache.generation || 0) + 1;
  };
}

// Load (or refresh) a ticket's detail into the shared cache. Fail-open: on an
// HTTP/GraphQL error the entry keeps any prior detail and records `error`
// (never throws to the caller). onChange fires after the loading flag flips and
// after the fetch settles, so each surface can re-render. Returns the in-flight
// promise (the Plan awaits it; the Inbox fires and forgets).
// A cached detail is served as is unless `force`, or linearIssueNeedsReread
// says it may be stale (`notifiedAt`, `revalidate`): then it stays on screen,
// with no loading state, while the reread runs.
export async function loadLinearIssue(
  identifier,
  { force = false, revalidate = false, notifiedAt = "", onChange } = {},
) {
  const key = String(identifier || "").toUpperCase();
  if (!key) return undefined;
  const notify = () => {
    try {
      onChange?.();
    } catch {
      /* a render error must not wedge the load */
    }
  };
  let cache = issueCache.get(key);
  const reread = force || linearIssueNeedsReread(cache, { notifiedAt, revalidate });
  if (!reread && (cache?.detail || cache?.inflight)) return cache?.inflight;
  if (cache?.inflight) {
    // That read may have started before what this caller knows about.
    const waited = cache.inflight;
    await waited;
    // The ticket may have been forgotten (its window closed) meanwhile.
    cache = issueCache.get(key);
    // Several callers waited out the same read (j/k over one ticket's rows):
    // the first starts one reread, and the rest join it, since it began after
    // they asked.
    if (cache?.inflight && cache.inflight !== waited) {
      if (cache.inflightCovers) {
        cache.inflightCovers.mark = laterMark(cache.inflightCovers.mark, notifiedAt);
      }
      return cache.inflight;
    }
    // The read just waited out may already be all this caller needed.
    if (!force && cache?.detail && !linearIssueNeedsReread(cache, { notifiedAt, revalidate })) {
      return undefined;
    }
  }
  cache = cache || { loading: false, error: "", detail: null, inflight: null };
  issueCache.set(key, cache);
  if (!reread || !cache.detail) {
    cache.loading = !cache.detail;
    notify();
  }
  const generation = cache.generation || 0;
  const seq = (cache.readSeq = (cache.readSeq || 0) + 1);
  const startedAt = Date.now();
  const covers = { mark: notifiedAt };
  const entry = cache;
  entry.inflightCovers = covers;
  entry.inflight = (async () => {
    try {
      const res = await fetch(`/api/linear/plan/issue/${encodeURIComponent(key)}`);
      const json = await res.json().catch(() => ({}));
      if (issueCache.get(key) !== entry) return;
      if (entry.writes || (entry.generation || 0) !== generation) return;
      // An older read never lands over a newer one, whichever lands first.
      if (seq < (entry.appliedSeq || 0)) return;
      if (res.ok && json.issue) {
        entry.appliedSeq = seq;
        entry.detail = json.issue;
        entry.error = json.error || "";
        entry.fetchedAt = startedAt;
        entry.notifiedThrough = laterMark(entry.notifiedThrough, covers.mark);
      } else {
        entry.error = json.error || `Linear returned ${res.status}`;
      }
    } catch (error) {
      if (issueCache.get(key) !== entry || seq < (entry.appliedSeq || 0)) return;
      entry.error = error.message || "Unable to load ticket.";
    } finally {
      if (issueCache.get(key) === entry) {
        if (entry.readSeq === seq) {
          entry.loading = false;
          entry.inflight = null;
          entry.inflightCovers = null;
        }
        notify();
      }
    }
  })();
  return entry.inflight;
}

// POST /api/linear/open to open a linear.app URL in the desktop app (server-side
// deep link, bypassing Chrome's external-protocol prompt). `fallbackToBrowser`
// (default true, the widget) opens the web app on any failure and never throws;
// the Inbox and Plan pass false so a failure surfaces as a thrown error they
// report through their own status line. An answer of reason:"off" (the
// server's desktop open is not turned on) or reason:"app-missing" (Linear.app
// is not installed; phase 3 increment 3.11) is no failure: the web app is the
// path then, so it opens the https URL whatever `fallbackToBrowser`.
// Except with no user activation (WAKE's OS-push route runs from a hashchange):
// the popup blocker would drop that tab silently, so a caller that passed
// fallbackToBrowser:false gets the error instead and falls back itself.
export async function openInLinearApp(url, { fallbackToBrowser = true } = {}) {
  if (typeof url !== "string" || !url) {
    if (fallbackToBrowser) return;
    throw new Error("No Linear URL.");
  }
  try {
    const res = await fetch("/api/linear/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.ok !== false) return;
    const webAppOk = res.ok && (json.reason === "off" || json.reason === "app-missing") &&
      globalThis.navigator?.userActivation?.isActive !== false;
    if (!fallbackToBrowser && !webAppOk) {
      throw new Error(json.error || "Couldn't open Linear.");
    }
  } catch (error) {
    if (!fallbackToBrowser) throw error;
  }
  window.open(url, "_blank", "noopener");
}
