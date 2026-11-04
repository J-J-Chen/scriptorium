// notification-dnd-config.js — the DND-alert-policy config core. Owns
// `notifications-config.json` parsing / normalization / reconciliation /
// persistence, the per-source DND state, and the boot-scoped revision/epoch
// fences. DND is ALERT POLICY, never data filtering, and a malformed/rolled-back
// config must fail open — the runtime watermarks + interval closures are the
// last trustworthy copy.
//
// createNotifDndConfig({ configPath, epoch, sources, now, intervalRetentionMs, publish, log,
//   stateLog, backupDir, onStateProblem })
// → { read, write, merge, sourceDndState, policySnapshot, setPublish, invalidate }.
// `sources` is the DND list (phase 3 increment 3.5: server.js passes
// plugin-core.js dndSourceIds(), core's bells then every manifest's), with no
// default; policySnapshot carries it as `dndSourceIds`.
// `epoch` is server.js's per-boot NOTIF_DND_POLICY_EPOCH; `publish` is late-bound
// (server sets it via setPublish once the store exists); `now` is injectable for
// probes. read() is stat-gated (unchanged file within the TTL → cached reconciled
// config), so an external truncation/rollback is still observed on the next read.
//
// The file loads through state-files.js ONCE, at construction (phase 2
// increment 2.2b, row `notifications-config`, newer mode roundTrip): a corrupt
// file is moved aside with a card (the first read then serves defaults: DND
// off, failing open), a version-less one is backed up (`stateLog` gets the
// `[state]` lines, `backupDir` the copy, `onStateProblem` the problem), and a
// newer version's raises an fyi card and keeps being read and saved. In-session
// reads keep the fail-open-and-repair path below: no quarantine, no card. A save
// writes v1 with the top-level and `dnd` keys this version does not know (never
// `dnd.epoch`, a per-boot fence); the per-source maps keep known sources only.
// merge() takes only `widgets`, `os` and `dnd.sources` from a request body.
import fsSync from "node:fs";
import { writeAtomicJson } from "./atomic-json.js";
import { isPlainObject, loadStateFile, stateFileRow } from "./state-files.js";

// notifications-config.json: its name, version and newer mode come from the
// STATE_FILES row.
const ROW = stateFileRow("notifications-config");

const NOTIF_DND_INTERVAL_MAX = 64;
const NOTIF_CONFIG_DEFAULTS = {
  version: 1,
  widgets: {},
  os: { enabled: true },
  dnd: { revision: 0, sources: {}, suppressedThrough: {}, suppressedIntervals: {} },
};
// The stat-gate ceiling: bounds how stale the interval-retention prune can drift
// when the file is unchanged (a read still re-reconciles at least this often).
const STAT_TTL_MS = 5000;

export function createNotifDndConfig({
  configPath,
  epoch,
  sources,
  now = Date.now,
  intervalRetentionMs,
  publish = () => {},
  log = () => {},
  // loadStateFile's logger (its `[state]` lines), backup dir (older files;
  // default <dir>/backups) and problem sink (server.js's reporter, which turns
  // problems into cards).
  stateLog = console,
  backupDir,
  onStateProblem,
}) {
  // Every product source with its own DND bell. A config written before a source
  // existed simply lacks its key (normalize treats a missing key as disabled).
  if (!Array.isArray(sources) || !sources.every((id) => typeof id === "string" && id)) {
    throw new TypeError("createNotifDndConfig: sources must be the DND source ids");
  }
  const NOTIF_DND_SOURCES = Object.freeze([...sources]);
  const NOTIF_DND_SOURCE_SET = new Set(NOTIF_DND_SOURCES);
  // The boot epoch plus a monotonic in-process revision orders independently
  // delivered HTTP widget snapshots, notification-socket alerts, and queued
  // native alerts without relying on wall-clock ordering across server restarts.
  let notifDndRevisionClock = 0;
  let notifDndRuntime = null;
  let notifConfigLastGood = null;
  let publishPolicy = publish;

  // stat-gate cache
  let statCacheKey = null;
  let statCachedAt = 0;
  let cachedReconciled = null;

  function notifConfigObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function normalizeNotifDndSources(value) {
    const raw = notifConfigObject(value);
    const sources = {};
    for (const source of NOTIF_DND_SOURCES) {
      if (typeof raw[source] === "boolean") sources[source] = raw[source];
    }
    return sources;
  }

  function normalizeNotifDndToken(value) {
    const raw = notifConfigObject(value);
    return typeof raw.epoch === "string" && raw.epoch &&
      Number.isSafeInteger(raw.revision) && raw.revision >= 0
      ? { epoch: raw.epoch, revision: raw.revision }
      : null;
  }

  function normalizeNotifDndWatermarks(value, sources, revision) {
    const raw = notifConfigObject(value);
    const watermarks = {};
    for (const source of NOTIF_DND_SOURCES) {
      const watermark = normalizeNotifDndToken(raw[source]);
      if (watermark) {
        watermarks[source] = watermark;
      } else if (sources[source] === true) {
        // Backfill configs written before the watermark existed. Revision is the
        // latest point at which this persisted policy could have become enabled.
        const legacyRevision = Number.isSafeInteger(raw[source]) && raw[source] >= 0
          ? raw[source]
          : revision;
        watermarks[source] = {
          epoch,
          revision: legacyRevision,
        };
      }
    }
    return watermarks;
  }

  function normalizeNotifDndIntervals(value, sources) {
    const raw = notifConfigObject(value);
    const intervals = {};
    for (const source of NOTIF_DND_SOURCES) {
      if (!Array.isArray(raw[source])) continue;
      const normalized = raw[source]
        .map((entry) => {
          const startedAt = Number(entry?.startedAt);
          const endedAt = entry?.endedAt == null ? null : Number(entry.endedAt);
          if (!Number.isFinite(startedAt) || startedAt < 0) return null;
          if (endedAt != null && (!Number.isFinite(endedAt) || endedAt < startedAt)) return null;
          if (endedAt == null && sources[source] !== true) return null;
          return { startedAt, endedAt };
        })
        .filter(Boolean)
        .slice(-NOTIF_DND_INTERVAL_MAX);
      if (normalized.length) intervals[source] = normalized;
    }
    return intervals;
  }

  // Interval history is suppression evidence, just like suppressedThrough. Once
  // this process has observed a closed interval, a malformed/rolled-back config
  // must not erase it or reopen it across an explicitly fail-open window.
  function reconcileNotifDndIntervals(previousRuntime, persisted, sources, observedAt) {
    const cutoff = observedAt - intervalRetentionMs;
    const reconciled = {};
    for (const source of NOTIF_DND_SOURCES) {
      const previous = previousRuntime?.suppressedIntervals?.[source] || [];
      const byStart = new Map();
      for (const interval of previous) {
        if (interval.endedAt != null && interval.endedAt < cutoff) continue;
        byStart.set(interval.startedAt, { ...interval });
      }

      // Persisted closed evidence is additive. A persisted open interval is
      // accepted only on first boot or when it was created after our last
      // observation; an older open interval restored after fail-open cannot
      // bridge that unsuppressed gap. Existing runtime closures always win; a
      // matching persisted closure may close a runtime-open entry, never reopen it.
      for (const interval of persisted[source] || []) {
        if (interval.endedAt != null && interval.endedAt < cutoff) continue;
        const existing = byStart.get(interval.startedAt);
        if (existing) {
          // Closing is monotonic. In the normal POST path the disk record carries
          // the exact transition timestamp, while runtime may still hold the
          // matching open record from just before the write.
          if (existing.endedAt == null && interval.endedAt != null) {
            byStart.set(interval.startedAt, { ...interval });
          }
          continue;
        }
        const acceptOpen =
          interval.endedAt != null ||
          (!previousRuntime ||
            (sources[source] === true && interval.startedAt >= previousRuntime.observedAt));
        if (acceptOpen) byStart.set(interval.startedAt, { ...interval });
      }

      const isEnabled = sources[source] === true;
      if (!isEnabled) {
        for (const [startedAt, interval] of byStart) {
          if (interval.endedAt == null) {
            byStart.set(startedAt, { ...interval, endedAt: observedAt });
          }
        }
      } else if (![...byStart.values()].some((interval) => interval.endedAt == null)) {
        // A legacy enabled config may predate interval history. Cover the same
        // bounded horizon the client remembers on first boot; later off->on
        // transitions begin exactly when this process observes them.
        const startedAt = previousRuntime
          ? observedAt
          : Math.max(0, observedAt - intervalRetentionMs);
        byStart.set(startedAt, { startedAt, endedAt: null });
      }

      const intervals = [...byStart.values()]
        .filter((interval) => interval.endedAt == null || interval.endedAt >= cutoff)
        .sort((a, b) => a.startedAt - b.startedAt)
        .slice(-NOTIF_DND_INTERVAL_MAX);
      if (intervals.length) reconciled[source] = intervals;
    }
    return reconciled;
  }

  // Unknown keys are kept at the top level and under `dnd` (a newer version's
  // fields survive this version's save); `dnd.epoch` is this boot's runtime
  // fence (reconcile adds it) and never persists. The per-source maps keep
  // known sources only.
  function normalizeNotifConfig(value) {
    const raw = notifConfigObject(value);
    const dnd = notifConfigObject(raw.dnd);
    const dndRevision = Number.isSafeInteger(dnd.revision) && dnd.revision >= 0
      ? dnd.revision
      : 0;
    const dndSources = normalizeNotifDndSources(dnd.sources);
    const {
      epoch: _epoch,
      revision: _revision,
      sources: _sources,
      suppressedThrough: _suppressedThrough,
      suppressedIntervals: _suppressedIntervals,
      ...dndExtra
    } = dnd;
    return {
      ...NOTIF_CONFIG_DEFAULTS,
      ...raw,
      version: ROW.version,
      widgets: { ...NOTIF_CONFIG_DEFAULTS.widgets, ...notifConfigObject(raw.widgets) },
      os: { ...NOTIF_CONFIG_DEFAULTS.os, ...notifConfigObject(raw.os) },
      dnd: {
        ...dndExtra,
        revision: dndRevision,
        sources: dndSources,
        suppressedThrough: normalizeNotifDndWatermarks(
          dnd.suppressedThrough,
          dndSources,
          dndRevision,
        ),
        suppressedIntervals: normalizeNotifDndIntervals(dnd.suppressedIntervals, dndSources),
      },
    };
  }

  function nextNotifDndRevision(after = 0) {
    notifDndRevisionClock = Math.max(notifDndRevisionClock + 1, after + 1);
    return notifDndRevisionClock;
  }

  function mergeNotifDndWatermark(persisted, observed) {
    if (!persisted) return observed || null;
    if (!observed) return persisted;
    if (persisted.epoch === observed.epoch) {
      return persisted.revision >= observed.revision ? persisted : observed;
    }
    if (persisted.epoch === epoch) return persisted;
    if (observed.epoch === epoch) return observed;
    // A same-process malformed/rollback observation must not erase the last
    // trusted fence. Open tabs retain older-epoch fences independently.
    return observed;
  }

  function policySnapshot(dnd) {
    const sources = {};
    const suppressedThrough = {};
    for (const source of NOTIF_DND_SOURCES) {
      sources[source] = dnd.sources?.[source] === true;
      const watermark = normalizeNotifDndToken(dnd.suppressedThrough?.[source]);
      if (watermark) suppressedThrough[source] = watermark;
    }
    return {
      epoch: dnd.epoch || epoch,
      revision: dnd.revision,
      sources,
      suppressedThrough,
      // The DND list itself (3.5): the FE's bells follow it, falling back to
      // its own constant when it is missing (an older server).
      dndSourceIds: [...NOTIF_DND_SOURCES],
    };
  }

  function notifDndDiskFingerprint(dnd, valid) {
    return JSON.stringify({
      valid,
      revision: dnd.revision,
      sources: dnd.sources,
      suppressedThrough: dnd.suppressedThrough,
      suppressedIntervals: dnd.suppressedIntervals,
    });
  }

  function writeConfigFile(config) {
    writeAtomicJson(configPath, config);
  }

  function reconcileNotifDndRuntime(config, valid) {
    const previousRuntime = notifDndRuntime;
    const dnd = config.dnd;
    const observedAt = now();
    const diskFingerprint = notifDndDiskFingerprint(dnd, valid);
    let revision;
    if (!notifDndRuntime) {
      notifDndRevisionClock = Math.max(notifDndRevisionClock, dnd.revision);
      revision = notifDndRevisionClock;
    } else if (notifDndRuntime.diskFingerprint === diskFingerprint) {
      revision = notifDndRuntime.revision;
    } else if (dnd.revision > notifDndRuntime.revision) {
      revision = dnd.revision;
      notifDndRevisionClock = Math.max(notifDndRevisionClock, revision);
    } else {
      // Missing/malformed/rolled-back config is a newer state within this boot.
      // Across boots, the policy epoch distinguishes a reset from a genuinely
      // old alert even if its numeric revision is lower.
      revision = nextNotifDndRevision(notifDndRuntime.revision);
    }

    const suppressedThrough = {};
    for (const source of NOTIF_DND_SOURCES) {
      const persisted = dnd.suppressedThrough[source];
      const observed = previousRuntime?.suppressedThrough?.[source];
      let watermark = mergeNotifDndWatermark(persisted, observed);
      if (
        previousRuntime &&
        previousRuntime.sources?.[source] !== true &&
        dnd.sources[source] === true
      ) {
        // A source can become enabled because a valid config was restored after
        // a malformed/fail-open interval, not only through the POST merge below.
        // Promote that observed transition to the effective runtime revision so
        // an OS alert authorized during the interval remains retired even if DND
        // is disabled again before its per-id native queue drains.
        watermark = mergeNotifDndWatermark(
          { epoch, revision },
          watermark,
        );
      }
      if (watermark) suppressedThrough[source] = watermark;
    }
    const suppressedIntervals = reconcileNotifDndIntervals(
      previousRuntime,
      dnd.suppressedIntervals,
      dnd.sources,
      observedAt,
    );
    notifDndRuntime = {
      diskFingerprint,
      revision,
      sources: { ...dnd.sources },
      suppressedThrough,
      suppressedIntervals,
      observedAt,
    };
    const reconciled = {
      ...config,
      dnd: {
        ...dnd,
        epoch,
        revision,
        suppressedThrough,
        suppressedIntervals,
      },
    };
    if (
      previousRuntime &&
      (
        revision !== previousRuntime.revision ||
        JSON.stringify(dnd.sources) !== JSON.stringify(previousRuntime.sources) ||
        JSON.stringify(suppressedThrough) !==
          JSON.stringify(previousRuntime.suppressedThrough)
      )
    ) {
      // Publish synchronously from the read that observed the transition. When
      // this read authorizes an alert, every socket therefore sees policy first
      // and the alert delta second. Publication is best-effort and must never turn
      // a config/read failure into notification loss.
      try {
        publishPolicy(policySnapshot(reconciled.dnd));
      } catch (error) {
        log("notification DND policy broadcast failed:", error?.message || error);
      }
    }
    return reconciled;
  }

  // The parse → reconcile → repair-write body (formerly readNotifConfigFile),
  // wrapped by the stat-gate in read().
  function readAndReconcile() {
    let valid = false;
    let raw;
    try {
      raw = JSON.parse(fsSync.readFileSync(configPath, "utf8"));
      valid = true;
    } catch {
      raw = null;
    }
    const hadRuntime = Boolean(notifDndRuntime);
    const normalized = normalizeNotifConfig(raw);
    // A parse-invalid file has no usable non-DND fields. Preserve those fields
    // from the last fully parsed config while still feeding the empty DND shape
    // through reconciliation so policy fails open and the prior fences close.
    const reconciliationInput = !valid && notifConfigLastGood
      ? { ...notifConfigLastGood, dnd: normalized.dnd }
      : normalized;
    const reconciled = reconcileNotifDndRuntime(reconciliationInput, valid);
    const reconciledDiffersFromDisk =
      notifDndDiskFingerprint(reconciled.dnd, true) !==
      notifDndDiskFingerprint(normalized.dnd, true);
    const canRepair = valid || Boolean(notifConfigLastGood);
    if (hadRuntime && canRepair && (!valid || reconciledDiffersFromDisk)) {
      // Atomic writes make a malformed live config exceptional, but external
      // rollback/truncation is still observable. The runtime's watermarks and
      // interval closures are the last trustworthy copy; repair any divergence
      // immediately so a crash/restart cannot erase or reopen that evidence.
      try {
        const diskConfig = normalizeNotifConfig(reconciled);
        writeConfigFile(diskConfig);
        notifDndRuntime.diskFingerprint = notifDndDiskFingerprint(diskConfig.dnd, true);
        notifConfigLastGood = diskConfig;
      } catch (error) {
        log("notification config recovery write failed:", error?.message || error);
      }
    }
    if (valid) {
      notifConfigLastGood = normalizeNotifConfig(reconciled);
    }
    return reconciled;
  }

  function statKey() {
    try {
      const st = fsSync.statSync(configPath, { throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : null;
    } catch {
      return null;
    }
  }

  // Stat-gated: an unchanged file within STAT_TTL_MS returns the cached reconciled
  // config; else re-parse+reconcile (which also observes an external truncation/
  // rollback and re-prunes intervals). Re-stats AFTER a possible repair-write so
  // the cache key reflects the file we just wrote.
  function read() {
    const key = statKey();
    const t = now();
    if (cachedReconciled && key !== null && key === statCacheKey && t - statCachedAt < STAT_TTL_MS) {
      return cachedReconciled;
    }
    const reconciled = readAndReconcile();
    cachedReconciled = reconciled;
    statCachedAt = t;
    statCacheKey = statKey();
    return reconciled;
  }

  function invalidate() {
    statCacheKey = null;
    cachedReconciled = null;
  }

  function write(config) {
    writeConfigFile(config);
    invalidate();
  }

  function merge(current, patch) {
    const base = normalizeNotifConfig(current);
    const update = notifConfigObject(patch);
    // A request body is whitelisted: `widgets` and `os` (each replaced whole
    // when it is an object) and `dnd.sources`. Its version, any other top-level
    // key, `dnd.epoch` and any other `dnd` key never persist; the file's own
    // unknown keys come from `base`.
    const body = {
      ...(isPlainObject(update.widgets) ? { widgets: update.widgets } : {}),
      ...(isPlainObject(update.os) ? { os: update.os } : {}),
    };
    const sourceUpdate = normalizeNotifDndSources(notifConfigObject(update.dnd).sources);
    const sourcePolicyChanged = Object.entries(sourceUpdate)
      .some(([source, enabled]) => base.dnd.sources[source] !== enabled);
    const nextRevision = sourcePolicyChanged
      ? nextNotifDndRevision(base.dnd.revision)
      : base.dnd.revision;
    const suppressedThrough = { ...base.dnd.suppressedThrough };
    const transitionAt = now();
    const suppressedIntervals = Object.fromEntries(
      Object.entries(base.dnd.suppressedIntervals).map(([source, intervals]) => [
        source,
        intervals.filter(
          (interval) =>
            interval.endedAt == null ||
            interval.endedAt >= transitionAt - intervalRetentionMs,
        ),
      ]),
    );
    for (const [source, enabled] of Object.entries(sourceUpdate)) {
      if (enabled && base.dnd.sources[source] !== true) {
        suppressedThrough[source] = {
          epoch,
          revision: nextRevision,
        };
        suppressedIntervals[source] = [
          ...(suppressedIntervals[source] || []),
          { startedAt: transitionAt, endedAt: null },
        ];
      } else if (!enabled && base.dnd.sources[source] === true) {
        const intervals = [...(suppressedIntervals[source] || [])];
        const openIndex = intervals.findLastIndex((interval) => interval.endedAt == null);
        if (openIndex >= 0) {
          intervals[openIndex] = { ...intervals[openIndex], endedAt: transitionAt };
        } else {
          // A pre-interval-schema enabled config has no trustworthy start time.
          // Conservatively cover the same bounded window the client remembers.
          intervals.push({
            startedAt: transitionAt - intervalRetentionMs,
            endedAt: transitionAt,
          });
        }
        suppressedIntervals[source] = intervals;
      }
    }
    return normalizeNotifConfig({
      ...base,
      ...body,
      dnd: {
        ...base.dnd,
        // The revision orders HTTP confirmations/polls against alert metadata on
        // the notification socket. Clients cannot choose it in the request body.
        revision: nextRevision,
        sources: {
          ...base.dnd.sources,
          ...sourceUpdate,
        },
        suppressedThrough,
        // Like revision/watermarks, interval evidence is server-owned. A client
        // cannot forge history that would silence a later Calendar occurrence.
        suppressedIntervals,
      },
    });
  }

  // DND is delivery policy only: source connectors keep ingesting unread entities
  // so badges and deliberate inbox opens remain truthful. System/watchdog cards
  // are never suppressible — their purpose is to keep notifier failures loud.
  function sourceDndState(source) {
    const dnd = read().dnd;
    return {
      enabled: Boolean(NOTIF_DND_SOURCE_SET.has(source) && dnd.sources?.[source] === true),
      epoch: dnd.epoch,
      revision: dnd.revision,
      suppressedThrough: normalizeNotifDndToken(dnd.suppressedThrough?.[source]),
      suppressedIntervals: dnd.suppressedIntervals?.[source] || [],
    };
  }

  function setPublish(fn) {
    publishPolicy = typeof fn === "function" ? fn : () => {};
  }

  // The boot load, once: it classifies, backs up a version-less file, moves a
  // corrupt one aside and reports (one card per boot). Its data is not used:
  // read() parses for itself. A corrupt file is gone by the first read, which
  // then serves defaults (DND off); a newer one is read and saved as v1.
  loadStateFile(configPath, {
    name: ROW.name,
    version: ROW.version,
    minVersion: ROW.minVersion ?? 0,
    newerMode: ROW.newer,
    cardKey: ROW.cardKey,
    validate: (json) => (isPlainObject(json) ? true : "is not an object"),
    defaults: () => null,
    ...(backupDir ? { backupDir } : {}),
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
    log: stateLog,
  });

  return { read, write, merge, sourceDndState, policySnapshot, setPublish, invalidate };
}
