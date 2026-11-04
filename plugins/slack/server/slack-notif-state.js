// Durable state for the Slack notification widget (slack-notifications.json).
//
// One home for the load/migrate and save of the v6 state file: channel mute
// levels, followed-thread subscriptions, the discovery thread registry, dismiss
// watermarks, the identity-scoped conversation activity index, and the lastGood
// card snapshot. Saves are an atomic temp+rename write (a torn file would
// otherwise be overwritten with empty defaults by the next debounced save,
// permanently losing every mute/follow/dismiss watermark).
//
// The file loads through state-files.js (row `slack-notif-state`, phase 2
// increment 2.2b): a file that can't be read, isn't JSON or isn't an object is
// moved aside with a card and the store boots on defaults, preserving the only
// copy. An older file (v0-v5) is backed up first; its v2-v5 upgrades then run in
// the normalizer below, which needs the file's own version. A newer version's
// file is served read-only: save() answers true without writing, and only a
// Disconnect's purge() rewrites it. The keys a newer version wrote survive a
// load and save at the top level and per channel, followed thread and
// registry thread; `dismissed`, `activity` and `lastGood` are rebuilt.
//
// writeAtomicJson / createDebouncedSaver, the state file path, the LAST_GOOD
// cap and the thread-activity-ts normalizer are injected (DI) so the store is
// unit-testable with real atomic-json.js over a temp dir; the state-files names
// come from the plugin SDK and the pure shape helpers from the leaves.

import { isPlainObject, loadStateFile, quarantineStateFile, stateFileRow } from "../../../plugin-sdk.js";
import { isSlackIdShape, isSlackTimestamp } from "./slack-common.js";
import {
  legacySlackMentionsOnly,
  normalizeSlackChannelLevels,
  normalizeSlackThreadSubscriptions,
} from "./slack-notify-levels.js";

// slack-notifications.json: its name, version and newer mode come from the
// STATE_FILES row. A bump past v6 adds a loadStateFile migration step.
const ROW = stateFileRow("slack-notif-state");
const STORE_VERSION = ROW.version; // 6
// The top-level keys this version writes; any other is a newer version's and is
// written back as it was read.
const FILE_KEYS = [
  "version",
  "dismissed",
  "channels",
  "mentionsOnly",
  "threadSubscriptions",
  "threads",
  "activity",
  "lastGood",
  "lastFullSuccessAt",
];

function emptyState() {
  return {
    dismissed: {},
    channels: {},
    threadSubscriptions: {},
    threads: {},
    activityIdentityKey: null,
    conversationActivity: {},
    lastGood: null,
    lastFullSuccessAt: 0,
    adoptLegacyThreads: false,
    migrated: false,
  };
}

export function createSlackNotifState({
  path,
  writeAtomicJson,
  createDebouncedSaver,
  normalizeThreadActivityTs,
  lastGoodCap,
  // loadStateFile's backup dir (older files; default <dir>/backups) and problem
  // sink (corrupt or newer files: server.js's reporter turns them into cards).
  backupDir,
  onStateProblem,
  debounceMs = 500,
  log = console,
}) {
  const problemOpts = {
    name: ROW.name,
    cardKey: ROW.cardKey,
    log,
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
  };
  // A newer version's file: served from memory, never written (save() answers
  // true without writing, so the debounce does not retry) until a purge.
  let readOnlyNewer = false;
  // The file's own top level as read, with this version's keys emptied: unknown
  // keys keep their values and their place when the file is written back.
  let rawTop = {};

  function load() {
    readOnlyNewer = false;
    rawTop = {};
    // No migrations map: the v2-v5 upgrades below need the file's own version,
    // which loadStateFile passes through unchanged after the backup.
    const loaded = loadStateFile(path, {
      ...problemOpts,
      version: STORE_VERSION,
      minVersion: ROW.minVersion,
      newerMode: ROW.newer,
      validate: (json) => isPlainObject(json) || "is not an object",
      defaults: () => null,
      backupDir,
    });
    readOnlyNewer = loaded.status === "newer";
    const payload = loaded.data;
    if (!isPlainObject(payload)) return emptyState();
    try {
      rawTop = { ...payload };
      for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
      // v3: dismissed is { conversationId: watermarkTs } — a dismissal hides a
      // conversation's card only up to the newest unread message ts seen when it
      // was dismissed; anything NEWER resurfaces the card. v2 stored bare
      // conversation ids, which hid a conversation FOREVER: every future DM or
      // mention in it was silently swallowed (the "missing Slack notifications"
      // bug). There's no record of when v2 dismissals happened, so they're
      // dropped — still-unread cards resurface once rather than stay invisible.
      let dismissed = {};
      let migrated = false;
      if (Array.isArray(payload?.dismissed)) {
        const dropped = payload.dismissed.filter((id) => typeof id === "string");
        if (dropped.length) {
          migrated = true;
          log.warn?.(
            `Slack notification state migrated v2→v3: dropped ${dropped.length} permanent conversation dismissal(s) (${dropped.join(", ")}); their unread cards may resurface once.`,
          );
        }
      } else if (payload?.dismissed && typeof payload.dismissed === "object") {
        dismissed = Object.fromEntries(
          Object.entries(payload.dismissed).filter(
            ([id, ts]) => typeof id === "string" && Number.isFinite(ts),
          ),
        );
      }
      // id -> { name, level }; see slack-notify-levels.js for the shape, the
      // meaning of each level, and the v5 `mentionsOnly` migration. The channel
      // name is only for display in the widget's demoted-channel list, so a
      // missing or stale one is harmless.
      const { channels, migrated: migratedChannels } = normalizeSlackChannelLevels(payload);
      // A kept channel keeps the keys a newer version wrote beside its name and
      // level (both always set from the normalized entry).
      for (const id of Object.keys(channels)) {
        const raw = ownEntry(payload.channels, id);
        if (isPlainObject(raw)) channels[id] = { ...raw, ...channels[id] };
      }
      const threadSubscriptions = normalizeSlackThreadSubscriptions(payload);
      // The same for a followed thread: channel, threadTs and name are always
      // set; an `upstream` this version can't read is dropped.
      for (const [key, entry] of Object.entries(threadSubscriptions)) {
        const raw = ownEntry(payload.threadSubscriptions, key);
        if (!isPlainObject(raw)) continue;
        const merged = { ...raw, ...entry };
        if (!("upstream" in entry)) delete merged.upstream;
        threadSubscriptions[key] = merged;
      }
      // "<channel>:<thread_ts>" -> discovery/activity hints. `subscribedHint`
      // never bypasses a live root probe; it only helps notification refreshes
      // spend their bounded replies budget on likely-relevant roots before
      // firehose-channel noise. The Messages metadata index makes no replies call.
      const threads = {};
      if (payload?.threads && typeof payload.threads === "object") {
        for (const [key, raw] of Object.entries(payload.threads)) {
          // One unusable thread is skipped, never the file: the injected ts
          // normalizer calls Number(), which throws on {"toString": 1}.
          try {
            if (!isPlainObject(raw)) continue;
            const channel = typeof raw.channel === "string" ? raw.channel : "";
            const threadTs = typeof raw.threadTs === "string" ? raw.threadTs : "";
            const lastActivityTs = normalizeThreadActivityTs(raw.lastActivityTs, threadTs);
            if (
              key !== `${channel}:${threadTs}` ||
              !isSlackIdShape(channel) ||
              !isSlackTimestamp(threadTs) ||
              !lastActivityTs
            ) {
              continue;
            }
            // Every known key is set or deleted here, so a raw value never
            // leaks through unchecked; any other key is kept as written.
            const entry = { ...raw, channel, threadTs, lastActivityTs };
            if (raw.participantHint === true) entry.participantHint = true;
            else delete entry.participantHint;
            if (typeof raw.subscribedHint === "boolean") entry.subscribedHint = raw.subscribedHint;
            else delete entry.subscribedHint;
            if (
              isSlackTimestamp(raw.mentionScanOldest) &&
              typeof raw.mentionScanCursor === "string" &&
              raw.mentionScanCursor.length > 0 &&
              raw.mentionScanCursor.length <= 1024
            ) {
              entry.mentionScanOldest = raw.mentionScanOldest;
              entry.mentionScanCursor = raw.mentionScanCursor;
            } else {
              delete entry.mentionScanOldest;
              delete entry.mentionScanCursor;
            }
            threads[key] = entry;
          } catch {
            // Skipped, as an invalid thread is.
          }
        }
      }
      // Timestamp-only conversation activity learned from Socket Mode events and
      // authoritative timeline reads. Keep it identity-scoped because Slack
      // conversation ids are meaningful only inside one workspace/viewer.
      const activityIdentityKey =
        typeof payload?.activity?.identityKey === "string" && payload.activity.identityKey
          ? payload.activity.identityKey
          : null;
      const conversationActivity =
        payload?.activity?.conversations && typeof payload.activity.conversations === "object"
          ? Object.fromEntries(
              Object.entries(payload.activity.conversations).filter(
                ([id, ts]) =>
                  isSlackIdShape(id) &&
                  isSlackTimestamp(ts),
              ),
            )
          : {};
      const lastGoodIdentityKey =
        typeof payload?.lastGood?.identityKey === "string" &&
        /^[A-Z0-9]{1,128}:[A-Z0-9]{1,128}$/.test(payload.lastGood.identityKey)
          ? payload.lastGood.identityKey
          : null;
      const lastGoodCredentialFingerprint =
        typeof payload?.lastGood?.credentialFingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(payload.lastGood.credentialFingerprint)
          ? payload.lastGood.credentialFingerprint
          : null;
      const lastGoodNotifications = Array.isArray(payload?.lastGood?.notifications)
        ? payload.lastGood.notifications
            .filter(
              (notification) =>
                notification &&
                typeof notification === "object" &&
                typeof notification.id === "string" &&
                notification.id,
            )
            .slice(0, lastGoodCap)
        : [];
      const lastGood = lastGoodIdentityKey
        ? {
            identityKey: lastGoodIdentityKey,
            credentialFingerprint: lastGoodCredentialFingerprint,
            data: {
              configured: true,
              workspaceUrl:
                typeof payload.lastGood.workspaceUrl === "string"
                  ? payload.lastGood.workspaceUrl
                  : "https://app.slack.com",
              appUrl:
                typeof payload.lastGood.appUrl === "string"
                  ? payload.lastGood.appUrl
                  : "slack://open",
              notifications: lastGoodNotifications,
            },
          }
        : null;
      const lastFullSuccessAt =
        Number.isFinite(payload?.lastFullSuccessAt) && payload.lastFullSuccessAt > 0
          ? payload.lastFullSuccessAt
          : 0;
      // v4 already attached an identity to the adjacent activity index. Treat
      // that key as the owner of its legacy top-level thread registry so the
      // upgrade preserves today's useful roots while making future identity
      // changes clear them. The live pre-index v3 format has no owner key, so it
      // is adopted once by the first authenticated identity; roots remain opaque
      // candidates and cannot display until a live subscribed probe succeeds.
      if (
        Number(payload?.version) === 4 &&
        activityIdentityKey &&
        Object.keys(threads).length > 0
      ) {
        migrated = true;
      }
      const adoptLegacyThreads =
        Number(payload?.version) === 3 &&
        !activityIdentityKey &&
        Object.keys(threads).length > 0;
      return {
        dismissed,
        channels,
        threadSubscriptions,
        threads,
        activityIdentityKey,
        conversationActivity,
        lastGood,
        lastFullSuccessAt,
        adoptLegacyThreads,
        migrated: migrated || migratedChannels,
      };
    } catch (error) {
      // A file that parsed and validated but still can't be applied: start on
      // defaults rather than crash the boot, and move a current-version file
      // aside (a newer one stays where it is, unwritten).
      rawTop = {};
      if (!readOnlyNewer) {
        quarantineStateFile(path, { ...problemOpts, detail: `could not be loaded (${error?.name || "Error"})` });
      }
      return emptyState();
    }
  }

  function save(snapshot) {
    // A newer version's file is never written this session: true, so the
    // debounced saver does not re-arm.
    if (readOnlyNewer) return true;
    try {
      // Atomic temp+rename so the 500ms debounced save can't leave a torn file
      // that would drop every mute/follow/dismiss watermark. Payload shape v6;
      // a newer version's top-level keys keep their place.
      writeAtomicJson(path, {
        ...rawTop,
        version: STORE_VERSION,
        dismissed: snapshot.dismissed,
        channels: snapshot.channels,
        // Legacy alias, still written: an older binary rolled back onto this
        // file loads only `mentionsOnly`, so every demoted channel degrades to
        // mentions-only — noisier than the user asked for, never broken, and
        // never silently promoted back to the firehose either.
        mentionsOnly: legacySlackMentionsOnly(snapshot.channels),
        threadSubscriptions: snapshot.threadSubscriptions,
        threads: snapshot.threads,
        activity: {
          identityKey: snapshot.activityIdentityKey,
          conversations: snapshot.conversationActivity,
        },
        lastGood: snapshot.lastGood
          ? {
              identityKey: snapshot.lastGood.identityKey,
              credentialFingerprint: snapshot.lastGood.credentialFingerprint,
              workspaceUrl: snapshot.lastGood.data.workspaceUrl,
              appUrl: snapshot.lastGood.data.appUrl,
              notifications: snapshot.lastGood.data.notifications,
            }
          : null,
        lastFullSuccessAt: snapshot.lastFullSuccessAt || 0,
      });
      return true;
    } catch (error) {
      log.warn?.("Unable to persist Slack notification state:", error.message);
      return false;
    }
  }

  // A single debounced saver (coalesce + retry-on-failure), created lazily on the
  // first scheduleSave so the snapshot getter is captured. scheduleSave keeps the
  // 500ms coalescing the manual timer had; flush() drains a pending save on the
  // way down (a no-op when nothing is pending, matching the old shutdown guard).
  let saver = null;
  let getSnapshot = null;
  function scheduleSave(snapshotFn) {
    getSnapshot = snapshotFn;
    if (!saver) {
      saver = createDebouncedSaver({
        save: () => save(getSnapshot()),
        debounceMs,
        log,
        label: "slack notification state",
      });
    }
    saver.saveSoon();
  }

  function flush() {
    if (saver && saver.pending) return saver.flush();
    return { ok: true };
  }

  // Disconnect: write the emptied state even over a newer version's file (its
  // data is this Slack's alone, as the ledgers' is) and keep none of its
  // unknown keys. True or false, as save() is; a failed write retries in the
  // background like any other save.
  function purge(snapshot) {
    saver?.cancel();
    readOnlyNewer = false;
    rawTop = {};
    const ok = save(snapshot);
    if (!ok && saver && getSnapshot) saver.saveSoon();
    return ok;
  }

  // A Slack owner change: the unknown top-level keys may be the old viewer's.
  function forgetUnknown() {
    rawTop = {};
  }

  function isReadOnly() {
    return readOnlyNewer;
  }

  return { load, save, scheduleSave, flush, purge, forgetUnknown, isReadOnly };
}

// An own entry of a raw map read from disk, else undefined.
function ownEntry(map, key) {
  return map && typeof map === "object" && Object.hasOwn(map, key) ? map[key] : undefined;
}
