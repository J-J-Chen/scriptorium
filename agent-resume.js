// Durable, provider-neutral agent session recovery.
//
// The terminal server owns lifecycle/orchestration; this module owns the
// security-sensitive data boundary:
//   - accept only a root provider hook's exact UUID + trusted transcript path,
//   - extract effective model/effort/permission settings from bounded JSONL,
//   - normalize the persisted shape fail-closed,
//   - construct resume argv semantically and shell-quote each token.
//
// Raw prompts and arbitrary launch argv never enter this module or the
// terminal registry.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { claudeTranscriptTrustRoot } from "./agent-adapter-claude.js";
import { codexTranscriptRoot } from "./agent-adapter-codex.js";
import { cursorChatRoot, cursorProjectsRoot } from "./agent-adapter-cursor.js";
import { shellQuote } from "./src/server/core/shell.js";

const PROVIDERS = new Set(["codex", "claude", "cursor"]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/;
const SIMPLE_VALUE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CODEX_EFFORTS = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
]);
// Codex records no effort when none is configured (phase 0 increment 0.7c
// stopped forcing one): its config default ran. Only that explicit record maps
// to this value; a resume or fork then passes no effort, so the CLI's config
// decides again. Never a CLI value.
export const CODEX_CONFIG_DEFAULT_EFFORT = "config-default";
const CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const CURSOR_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
// The only values Codex 0.164's `--ask-for-approval` accepts. A recorded
// "untrusted" (its strictest, gone from the CLI) is refused, never loosened:
// see `unsupported-approval` in buildAgentResumeLaunch.
const CODEX_APPROVALS = new Set(["on-request", "never"]);
const CODEX_SANDBOXES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
const CLAUDE_PERMISSIONS = new Set([
  "default",
  "manual",
  "acceptEdits",
  "auto",
  "dontAsk",
  "plan",
  "bypassPermissions",
]);
const MAX_JSONL_TAIL_BYTES = 32 * 1024 * 1024;
const MAX_WORKSPACE_ROOTS = 32;

function cleanString(value, { pattern = SIMPLE_VALUE_RE, max = 200 } = {}) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\0\r\n]/.test(trimmed)) return null;
  return pattern.test(trimmed) ? trimmed : null;
}

function cleanModel(value) {
  return cleanString(value, { pattern: MODEL_RE, max: 200 });
}

function cleanConfigValue(value, max = 200) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return (
    trimmed &&
    trimmed.length <= max &&
    !/[\0-\x1f\x7f]/.test(trimmed)
  )
    ? trimmed
    : null;
}

function cleanSimple(value) {
  return cleanString(value, { pattern: SIMPLE_VALUE_RE, max: 64 });
}

function cleanUuid(value) {
  return typeof value === "string" && UUID_RE.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

function cleanAbsolutePath(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096 ||
    value.includes("\0") ||
    !path.isAbsolute(value)
  ) {
    return null;
  }
  return path.resolve(value);
}

function cleanTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function cleanNonnegativeNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function cleanWorkspaceRoots(value) {
  if (!Array.isArray(value)) return [];
  const roots = [];
  for (const candidate of value) {
    const root = cleanAbsolutePath(candidate);
    if (root && !roots.includes(root)) roots.push(root);
    if (roots.length >= MAX_WORKSPACE_ROOTS) break;
  }
  return roots;
}

function cleanEffort(value) {
  const level =
    value && typeof value === "object" && !Array.isArray(value)
      ? value.level
      : value;
  return cleanSimple(level)?.toLowerCase() || null;
}

// A Codex turn_context or thread_settings_applied effort. Codex 0.164 with no
// configured effort writes no `effort`/`reasoning_effort` key and an explicit
// `collaboration_mode.settings.reasoning_effort: null`: that is the config
// default. Anything else without an effort stays unknown (fail closed).
function codexRecordedEffort(payload) {
  const effort = cleanEffort(payload.reasoning_effort ?? payload.effort);
  if (effort) return effort;
  const settings = payload.collaboration_mode?.settings;
  return payload.reasoning_effort == null && payload.effort == null &&
    settings && typeof settings === "object" &&
    Object.hasOwn(settings, "reasoning_effort") && settings.reasoning_effort === null
    ? CODEX_CONFIG_DEFAULT_EFFORT
    : null;
}

function cleanPermissionMode(value) {
  const mode = cleanString(value, {
    pattern: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
    max: 64,
  });
  return mode || null;
}

// The trusted roots are the adapters' store functions (agent-adapter-<kind>.js);
// Claude's is never profile-aware.
function defaultTranscriptRoot(provider) {
  if (provider === "codex") {
    return codexTranscriptRoot();
  }
  if (provider === "cursor") {
    return cursorChatRoot();
  }
  return claudeTranscriptTrustRoot();
}

function isWithin(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function normalizeCursorStorePath(filePath) {
  const base = path.basename(filePath);
  if (base === "store.db-wal" || base === "store.db-shm") {
    return path.join(path.dirname(filePath), "store.db");
  }
  return filePath;
}

function isCursorStoreIdentityPath(filePath) {
  return path.basename(filePath) === "store.db";
}

function trustedPathUnderRoot(root, candidate, sessionId) {
  let realRoot;
  let realCandidate;
  try {
    realRoot = fsSync.realpathSync(path.resolve(root));
    realCandidate = fsSync.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!isWithin(realRoot, realCandidate)) return null;
  const basename = path.basename(realCandidate);
  const parent = path.basename(path.dirname(realCandidate));
  if (basename === "store.db") {
    return parent.toLowerCase() === sessionId ? realCandidate : null;
  }
  if (basename.toLowerCase() === `${sessionId}.jsonl`) return realCandidate;
  if (basename.toLowerCase().includes(sessionId) && basename.endsWith(".jsonl")) {
    return realCandidate;
  }
  return null;
}

function trustedCursorIdentityPath(sessionId, value, explicitRoot) {
  const transcriptPath = cleanAbsolutePath(value);
  if (!transcriptPath || !sessionId) return null;
  const normalized = normalizeCursorStorePath(transcriptPath);
  const roots = explicitRoot
    ? [explicitRoot]
    : [cursorChatRoot(), cursorProjectsRoot()];
  for (const root of roots) {
    const trusted = trustedPathUnderRoot(root, normalized, sessionId);
    if (trusted) return trusted;
  }
  return null;
}

function findCursorStoreBySessionId(sessionId, explicitRoot) {
  const id = cleanUuid(sessionId);
  if (!id) return null;
  const roots = explicitRoot ? [explicitRoot] : [cursorChatRoot()];
  for (const root of roots) {
    let entries;
    try {
      entries = fsSync.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const storePath = path.join(root, entry.name, id, "store.db");
      const trusted = trustedPathUnderRoot(root, storePath, id);
      if (trusted) return trusted;
    }
  }
  return null;
}

function trustedTranscriptPath(provider, sessionId, value, explicitRoot) {
  if (provider === "cursor") {
    return trustedCursorIdentityPath(sessionId, value, explicitRoot);
  }
  const transcriptPath = cleanAbsolutePath(value);
  if (!transcriptPath || !sessionId) return null;
  let root;
  let realTranscriptPath;
  try {
    root = fsSync.realpathSync(
      path.resolve(explicitRoot || defaultTranscriptRoot(provider)),
    );
    realTranscriptPath = fsSync.realpathSync(transcriptPath);
  } catch {
    return null;
  }
  if (!isWithin(root, realTranscriptPath)) return null;

  const basename = path.basename(realTranscriptPath);
  if (provider === "claude") {
    if (basename.toLowerCase() !== `${sessionId}.jsonl`) return null;
  } else if (!basename.toLowerCase().includes(sessionId)) {
    return null;
  }
  return realTranscriptPath;
}

export function normalizeAgentResume(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const provider = PROVIDERS.has(value.provider) ? value.provider : null;
  if (!provider) return null;

  const permissionMode = cleanPermissionMode(value.permissionMode);
  const approvalPolicy = cleanSimple(value.approvalPolicy)?.toLowerCase() || null;
  const sandboxMode = cleanSimple(value.sandboxMode)?.toLowerCase() || null;
  const permissionProfileType =
    cleanSimple(value.permissionProfileType)?.toLowerCase() || null;
  return {
    version: 1,
    provider,
    sessionId: cleanUuid(value.sessionId),
    transcriptPath: cleanAbsolutePath(value.transcriptPath),
    cwd: cleanAbsolutePath(value.cwd),
    model: cleanModel(value.model),
    modelProvider: cleanConfigValue(value.modelProvider),
    effort: cleanEffort(value.effort),
    permissionMode,
    approvalPolicy,
    sandboxMode,
    permissionProfileType,
    workspaceRoots: cleanWorkspaceRoots(value.workspaceRoots),
    transcriptBytes: cleanNonnegativeNumber(value.transcriptBytes),
    transcriptCompleteBytes: cleanNonnegativeNumber(
      value.transcriptCompleteBytes,
    ),
    transcriptMtimeMs: cleanNonnegativeNumber(value.transcriptMtimeMs),
    codexThreadUpdatedAtMs: cleanNonnegativeNumber(
      value.codexThreadUpdatedAtMs,
    ),
    codexTranscriptSettingsAtMs: cleanNonnegativeNumber(
      value.codexTranscriptSettingsAtMs,
    ),
    codexTranscriptSettingsUnknown: Boolean(
      value.codexTranscriptSettingsUnknown,
    ),
    foregroundActive: Boolean(value.foregroundActive),
    capturedAt: cleanTimestamp(value.capturedAt),
    updatedAt: cleanTimestamp(value.updatedAt),
    hookSource: cleanSimple(value.hookSource)?.toLowerCase() || null,
    settingsSource:
      value.settingsSource === "transcript" ||
      value.settingsSource === "hook" ||
      value.settingsSource === "codex-state-db" ||
      value.settingsSource === "assumed-yolo" ||
      value.settingsSource === "assumed-ask"
        ? value.settingsSource
        : null,
  };
}

// Re-check a persisted agentResume's transcript path before a server-side read:
// the registry is a file on disk and normalizeAgentResume only shape-checks the
// path. Same default roots as hook capture, so a path trusted then is trusted now.
export function trustedAgentTranscriptPath(value) {
  const spec = normalizeAgentResume(value);
  if (!spec?.sessionId || !spec.transcriptPath || spec.provider === "cursor") return null;
  return trustedTranscriptPath(spec.provider, spec.sessionId, spec.transcriptPath);
}

// The two plain files a Cursor window description reads, each re-trusted
// (realpath under its root, exact basename, parent dir = the session id):
//   transcriptPath: <projects>/<slug(workspace)>/agent-transcripts/<id>/<id>.jsonl,
//     the CLI's JSONL copy of the chat (every chat has one);
//   metaPath: <chats>/<md5(workspace)>/<id>/meta.json, holding its title.
// Never the store.db: SQLite opens it read-write even read-only (it would
// create -wal/-shm in ~/.cursor), and it also holds blobEncryptionKey and every
// tool output. Either bound form resolves: a store.db binding finds its
// sibling meta.json and the workspace in it; a JSONL binding is used as is.
// `cwd` (the terminal's) is the next guess, then a bounded scan of the root.
// Sync: a few stats and one small read; the scans run only when both miss.
const CURSOR_META_MAX_BYTES = 64 * 1024;
const cursorSlug = (dir) =>
  path.resolve(dir).replace(/[^A-Za-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
const cursorChatHash = (dir) => createHash("md5").update(path.resolve(dir)).digest("hex");

function trustedCursorFile(root, candidate, sessionId, basename, parents = [sessionId]) {
  let realRoot;
  let real;
  try {
    realRoot = fsSync.realpathSync(path.resolve(root));
    real = fsSync.realpathSync(candidate);
    if (!fsSync.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  if (!isWithin(realRoot, real) || path.basename(real).toLowerCase() !== basename) return null;
  return parents.includes(path.basename(path.dirname(real)).toLowerCase()) ? real : null;
}

function cursorMetaCwd(metaPath) {
  try {
    if (fsSync.statSync(metaPath).size > CURSOR_META_MAX_BYTES) return null;
    const cwd = JSON.parse(fsSync.readFileSync(metaPath, "utf8"))?.cwd;
    return cleanAbsolutePath(cwd);
  } catch {
    return null;
  }
}

function scanCursorRoot(root, relative, trust) {
  let dirs;
  try {
    dirs = fsSync.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const found = trust(path.join(root, dir.name, ...relative));
    if (found) return found;
  }
  return null;
}

export function trustedCursorDescribeFiles(value, { cwd = null } = {}) {
  const spec = normalizeAgentResume(value);
  if (spec?.provider !== "cursor" || !spec.sessionId) return null;
  const id = spec.sessionId;
  const chatsRoot = cursorChatRoot();
  const projectsRoot = cursorProjectsRoot();
  const bound = spec.transcriptPath ? normalizeCursorStorePath(spec.transcriptPath) : null;
  const terminalCwd = cleanAbsolutePath(cwd);
  const jsonlName = `${id}.jsonl`;
  const trustMeta = (candidate) => trustedCursorFile(chatsRoot, candidate, id, "meta.json");
  // The flat legacy layout keeps <id>.jsonl directly in agent-transcripts/.
  const trustJsonl = (candidate) =>
    trustedCursorFile(projectsRoot, candidate, id, jsonlName, [id, "agent-transcripts"]);

  let metaPath = bound && path.basename(bound) === "store.db"
    ? trustMeta(path.join(path.dirname(bound), "meta.json")) : null;
  if (!metaPath && terminalCwd) metaPath = trustMeta(path.join(chatsRoot, cursorChatHash(terminalCwd), id, "meta.json"));
  if (!metaPath) metaPath = scanCursorRoot(chatsRoot, [id, "meta.json"], trustMeta);

  let transcriptPath = bound && path.basename(bound).toLowerCase() === jsonlName ? trustJsonl(bound) : null;
  if (!transcriptPath) {
    const workspace = metaPath ? cursorMetaCwd(metaPath) : null;
    for (const dir of new Set([workspace, terminalCwd].filter(Boolean))) {
      transcriptPath = trustJsonl(path.join(projectsRoot, cursorSlug(dir), "agent-transcripts", id, jsonlName));
      if (transcriptPath) break;
    }
  }
  if (!transcriptPath) transcriptPath = scanCursorRoot(projectsRoot, ["agent-transcripts", id, jsonlName], trustJsonl);
  return { transcriptPath, metaPath };
}

function parseJsonlBuffer(
  buffer,
  { absoluteStart = 0, skipLeadingPartial = false } = {},
) {
  let cursor = 0;
  let completeBytes = absoluteStart;
  let truncatedRecord = false;
  let malformedRecordCount = 0;
  if (skipLeadingPartial && buffer.length) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) {
      return {
        records: [],
        completeBytes,
        truncatedRecord: true,
        malformedRecordCount,
      };
    }
    cursor = firstNewline + 1;
    completeBytes = absoluteStart + cursor;
  }

  const records = [];
  while (cursor < buffer.length) {
    const newline = buffer.indexOf(0x0a, cursor);
    const end = newline < 0 ? buffer.length : newline;
    let line = buffer.subarray(cursor, end);
    if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
    if (line.length) {
      try {
        const parsed = JSON.parse(line.toString("utf8"));
        if (parsed && typeof parsed === "object") records.push(parsed);
        if (newline < 0) completeBytes = absoluteStart + end;
      } catch {
        malformedRecordCount += 1;
        if (newline < 0) truncatedRecord = true;
        // A malformed newline-terminated record cannot become valid later and
        // is still safe to advance past. Only a final unterminated fragment
        // remains behind the durable complete-record fence.
      }
    } else if (newline < 0) {
      completeBytes = absoluteStart + end;
    }
    if (newline < 0) break;
    completeBytes = absoluteStart + newline + 1;
    cursor = newline + 1;
  }
  return {
    records,
    completeBytes,
    truncatedRecord,
    malformedRecordCount,
  };
}

function readJsonlTailSnapshot(filePath, maxBytes = MAX_JSONL_TAIL_BYTES) {
  const safePath = cleanAbsolutePath(filePath);
  if (!safePath) return null;
  let fd;
  try {
    fd = fsSync.openSync(safePath, "r");
    const stat = fsSync.fstatSync(fd);
    const size = stat.size;
    const requested = Number(maxBytes);
    const bounded =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, MAX_JSONL_TAIL_BYTES)
        : MAX_JSONL_TAIL_BYTES;
    const length = Math.min(size, Math.max(4096, bounded));
    const start = Math.max(0, size - length);
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = fsSync.readSync(fd, buffer, offset, length - offset, start + offset);
      if (!read) break;
      offset += read;
    }
    const parsed = parseJsonlBuffer(buffer.subarray(0, offset), {
      absoluteStart: start,
      skipLeadingPartial: start > 0,
    });
    return {
      ...parsed,
      transcriptBytes: size,
      transcriptMtimeMs: stat.mtimeMs,
      truncatedPrefix: start > 0,
    };
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Read a bounded tail. Dropping the first partial line makes every returned
// record independently parseable even when the file is much larger than the
// bound. Session metadata is supplied by the hook; only recent effective
// settings are needed from the tail.
export function readJsonlTail(filePath, maxBytes = MAX_JSONL_TAIL_BYTES) {
  return readJsonlTailSnapshot(filePath, maxBytes)?.records || [];
}

// Read a bounded tail ending at a previously captured Stop-hook byte offset.
// Records appended after the hook helper captured that fence must not change
// how the older Stop is classified. A final partial record is ignored safely.
export function readJsonlTailThrough(
  filePath,
  endOffset,
  maxBytes = MAX_JSONL_TAIL_BYTES,
) {
  return (
    readJsonlTailThroughSnapshot(filePath, endOffset, maxBytes)?.records || []
  );
}

// Same Stop-fenced read, with coverage metadata. Consumers that want to treat
// the ABSENCE of a provider record as evidence must first prove this snapshot
// covers the relevant process epoch; the records-only helper above deliberately
// cannot make that claim.
export function readJsonlTailThroughSnapshot(
  filePath,
  endOffset,
  maxBytes = MAX_JSONL_TAIL_BYTES,
) {
  const end = endOffset;
  const requested = Number(maxBytes);
  if (!Number.isSafeInteger(end) || end < 0) return null;
  const bounded =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_JSONL_TAIL_BYTES)
      : MAX_JSONL_TAIL_BYTES;
  const start = Math.max(0, end - Math.max(4096, bounded));
  const snapshot = readJsonlRange(filePath, start, end, {
    skipLeadingPartial: start > 0,
  });
  return snapshot
    ? {
        ...snapshot,
        startOffset: start,
        endOffset: end,
        truncatedPrefix: start > 0,
      }
    : null;
}

function readJsonlRange(
  filePath,
  start,
  end,
  { skipLeadingPartial = false } = {},
) {
  const safePath = cleanAbsolutePath(filePath);
  const safeStart = Number(start);
  const safeEnd = Number(end);
  if (
    !safePath ||
    !Number.isSafeInteger(safeStart) ||
    !Number.isSafeInteger(safeEnd) ||
    safeStart < 0 ||
    safeEnd < safeStart ||
    safeEnd - safeStart > MAX_JSONL_TAIL_BYTES
  ) {
    return null;
  }
  let fd;
  try {
    fd = fsSync.openSync(safePath, "r");
    const length = safeEnd - safeStart;
    if (fsSync.fstatSync(fd).size < safeEnd) return null;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = fsSync.readSync(
        fd,
        buffer,
        offset,
        length - offset,
        safeStart + offset,
      );
      if (!read) break;
      offset += read;
    }
    if (offset !== length) return null;
    return parseJsonlBuffer(buffer, {
      absoluteStart: safeStart,
      skipLeadingPartial,
    });
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try {
        fsSync.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Workspace roots belong to a cwd. Codex 0.161 and older listed them on every
// turn_context (`workspace_roots`); 0.162+ lists `runtime_workspace_roots` only
// on the rollout's own (first) session_meta and on thread_settings_applied, and
// its turn_context carries none. A record without a list inherits the newest
// list seen for the same cwd. With none seen, `workspaceRoots` is left out
// (unknown) rather than emptied, so applyTranscriptObservation keeps the
// durable roots for that cwd instead of dropping every `--add-dir`.
export function extractCodexResumeSettings(records) {
  let modelProvider = null;
  let settings = null;
  let sawSessionMeta = false;
  let knownRoots = null;
  const rootsFor = (cwd, listed) => {
    if (Array.isArray(listed)) {
      knownRoots = { cwd, workspaceRoots: cleanWorkspaceRoots(listed) };
      return { workspaceRoots: knownRoots.workspaceRoots };
    }
    return cwd && knownRoots?.cwd === cwd
      ? { workspaceRoots: knownRoots.workspaceRoots }
      : {};
  };
  for (const record of records) {
    if (record?.type === "session_meta" && record.payload) {
      modelProvider =
        cleanConfigValue(
          record.payload.model_provider_id ||
            record.payload.model_provider,
        ) || modelProvider;
      // A subagent's rollout repeats its parent's session_meta after its own.
      if (!sawSessionMeta) {
        sawSessionMeta = true;
        rootsFor(
          cleanAbsolutePath(record.payload.cwd),
          record.payload.runtime_workspace_roots,
        );
      }
      continue;
    }

    if (record?.type === "turn_context" && record.payload) {
      const payload = record.payload;
      const sandbox =
        typeof payload.sandbox_policy === "string"
          ? payload.sandbox_policy
          : payload.sandbox_policy?.type ||
            payload.file_system_sandbox_policy?.type;
      modelProvider =
        cleanConfigValue(
          payload.model_provider_id || payload.model_provider,
        ) ||
        modelProvider;
      const cwd = cleanAbsolutePath(payload.cwd);
      settings = {
        model: cleanModel(payload.model),
        modelProvider,
        effort: codexRecordedEffort(payload),
        approvalPolicy:
          cleanSimple(payload.approval_policy)?.toLowerCase() || null,
        sandboxMode: cleanSimple(sandbox)?.toLowerCase() || null,
        permissionProfileType:
          cleanSimple(payload.permission_profile?.type)?.toLowerCase() ||
          null,
        cwd,
        ...rootsFor(
          cwd,
          payload.workspace_roots ?? payload.runtime_workspace_roots,
        ),
        codexTranscriptSettingsAtMs:
          cleanNonnegativeNumber(Date.parse(record.timestamp)) || null,
        codexTranscriptSettingsUnknown: false,
      };
      continue;
    }

    if (
      record?.type !== "event_msg" ||
      record.payload?.type !== "thread_settings_applied" ||
      !record.payload.thread_settings
    ) {
      continue;
    }
    const payload = record.payload.thread_settings;
    const previous = settings || {};
    const cwd = cleanAbsolutePath(payload.cwd);
    const permissionProfileType =
      cleanSimple(payload.permission_profile?.type)?.toLowerCase() || null;
    const sandbox =
      typeof payload.sandbox_policy === "string"
        ? payload.sandbox_policy
        : payload.sandbox_policy?.type ||
          payload.file_system_sandbox_policy?.type;
    modelProvider =
      cleanConfigValue(
        payload.model_provider_id || payload.model_provider,
      ) ||
      modelProvider;
    settings = {
      model: cleanModel(payload.model),
      modelProvider,
      effort: codexRecordedEffort(payload),
      approvalPolicy:
        cleanSimple(payload.approval_policy)?.toLowerCase() || null,
      // Current thread_settings_applied omits the coarse sandbox when a
      // profile stays unchanged. Disabled is unambiguously full access; for
      // any other unchanged profile retain the last observed coarse mode.
      // Managed profiles are not representable exactly by that coarse mode
      // and are explicitly handled as an assumed mode at launch (assumed-ask,
      // or assumed-yolo with `assumeYolo`).
      sandboxMode:
        cleanSimple(sandbox)?.toLowerCase() ||
        (permissionProfileType === "disabled"
          ? "danger-full-access"
          : permissionProfileType === previous.permissionProfileType
            ? previous.sandboxMode || null
            : null),
      permissionProfileType,
      cwd,
      ...rootsFor(
        cwd,
        payload.runtime_workspace_roots ?? payload.workspace_roots,
      ),
      codexTranscriptSettingsAtMs:
        cleanNonnegativeNumber(Date.parse(record.timestamp)) || null,
      codexTranscriptSettingsUnknown: false,
    };
  }
  return settings || {};
}

// Codex's durable thread table is newer and more authoritative than JSONL:
// picker changes to model, effort, or permissions are committed there even
// before another turn writes a turn_context record. Accept a row only when its
// UUID and rollout path both match the already-trusted provider transcript.
function codexThreadObservation(spec, threadState, explicitRoot) {
  const unavailable = {
    spec: null,
    errorCode: "codex-state-unavailable",
  };
  if (
    spec?.provider !== "codex" ||
    !threadState ||
    typeof threadState !== "object"
  ) {
    return unavailable;
  }
  if (spec.codexTranscriptSettingsUnknown) {
    return {
      spec: null,
      errorCode: "codex-transcript-settings-unknown",
    };
  }
  const rowSessionId = cleanUuid(threadState.id);
  if (!rowSessionId || rowSessionId !== spec.sessionId) return unavailable;
  const rowTranscriptPath = trustedTranscriptPath(
    "codex",
    rowSessionId,
    threadState.rolloutPath || threadState.rollout_path,
    explicitRoot,
  );
  const specTranscriptPath = trustedTranscriptPath(
    "codex",
    spec.sessionId,
    spec.transcriptPath,
    explicitRoot,
  );
  if (
    !rowTranscriptPath ||
    !specTranscriptPath ||
    rowTranscriptPath !== specTranscriptPath
  ) {
    return unavailable;
  }

  let sandboxPolicy =
    threadState.sandboxPolicy ?? threadState.sandbox_policy;
  if (typeof sandboxPolicy === "string") {
    if (sandboxPolicy.length > 256 * 1024) return unavailable;
    try {
      sandboxPolicy = JSON.parse(sandboxPolicy);
    } catch {
      return unavailable;
    }
  }
  if (
    !sandboxPolicy ||
    typeof sandboxPolicy !== "object" ||
    Array.isArray(sandboxPolicy)
  ) {
    return unavailable;
  }
  const permissionProfileType =
    cleanSimple(sandboxPolicy.type)?.toLowerCase() || null;
  const sandboxMode =
    permissionProfileType === "disabled"
      ? "danger-full-access"
      : CODEX_SANDBOXES.has(permissionProfileType)
        ? permissionProfileType
        : null;
  const preciseUpdatedAtMs = cleanNonnegativeNumber(
    threadState.updatedAtMs ?? threadState.updated_at_ms,
  );
  const updatedAtMs =
    preciseUpdatedAtMs ||
    (cleanNonnegativeNumber(
      threadState.updatedAt ?? threadState.updated_at,
    ) || 0) *
      1000 ||
    null;
  const transcriptSettingsAtMs = cleanNonnegativeNumber(
    spec.codexTranscriptSettingsAtMs,
  );
  const orderingToleranceMs =
    preciseUpdatedAtMs == null ? 1000 : 0;
  if (
    transcriptSettingsAtMs != null &&
    updatedAtMs != null &&
    transcriptSettingsAtMs > updatedAtMs + orderingToleranceMs
  ) {
    // Codex appends rollout items before updating SQLite. A power loss can
    // therefore leave one complete, strictly newer settings record on disk
    // while the thread row still describes the prior configuration. Never
    // launch the stale row or field-merge the two atomic snapshots.
    return { spec: null, errorCode: "codex-state-stale" };
  }
  const observed = normalizeAgentResume({
    ...spec,
    transcriptPath: rowTranscriptPath,
    cwd: cleanAbsolutePath(threadState.cwd) || spec.cwd,
    model: cleanModel(threadState.model),
    modelProvider: cleanConfigValue(
      threadState.modelProvider ?? threadState.model_provider,
    ),
    // A NULL row effort is the config default only when the transcript
    // recorded exactly that; otherwise it stays unknown (missing-effort).
    effort:
      cleanEffort(threadState.reasoningEffort ?? threadState.reasoning_effort) ||
      ((threadState.reasoningEffort ?? threadState.reasoning_effort) == null &&
      spec.effort === CODEX_CONFIG_DEFAULT_EFFORT
        ? CODEX_CONFIG_DEFAULT_EFFORT
        : null),
    approvalPolicy:
      cleanSimple(
        threadState.approvalMode ?? threadState.approval_mode,
      )?.toLowerCase() || null,
    sandboxMode,
    permissionProfileType,
    codexThreadUpdatedAtMs: updatedAtMs,
    settingsSource: "codex-state-db",
    updatedAt: new Date().toISOString(),
  });
  return { spec: observed, errorCode: null };
}

export function extractClaudeResumeSettings(records) {
  let model = null;
  let effort = null;
  let permissionMode = null;
  let modelIndex = -1;
  let effortIndex = -1;
  let permissionIndex = -1;
  let modelCommandIndex = -1;
  let effortCommandIndex = -1;
  let permissionCommandIndex = -1;

  const hasRootCommand = (record, name) => {
    if (record?.type !== "user" || record.isSidechain === true) return false;
    let content;
    try {
      content = JSON.stringify(record.message?.content);
    } catch {
      return false;
    }
    return (
      typeof content === "string" &&
      content.includes(`<command-name>/${name}</command-name>`)
    );
  };

  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (modelCommandIndex < 0 && hasRootCommand(record, "model")) {
      modelCommandIndex = index;
    }
    if (effortCommandIndex < 0 && hasRootCommand(record, "effort")) {
      effortCommandIndex = index;
    }
    if (
      permissionCommandIndex < 0 &&
      (hasRootCommand(record, "permissions") ||
        hasRootCommand(record, "permission-mode"))
    ) {
      permissionCommandIndex = index;
    }
    if (
      !model &&
      record?.type === "assistant" &&
      record.isSidechain !== true &&
      record.message?.model !== "<synthetic>"
    ) {
      model = cleanModel(record.message?.model);
      if (model) modelIndex = index;
    }
    if (!effort && record?.type === "assistant" && record.isSidechain !== true) {
      effort = cleanEffort(record?.effort);
      if (effort) effortIndex = index;
    }
    if (!permissionMode && record?.type === "permission-mode") {
      permissionMode = cleanPermissionMode(record.permissionMode);
      if (permissionMode) permissionIndex = index;
    }
    if (!permissionMode) {
      permissionMode = cleanPermissionMode(record?.permissionMode);
      if (permissionMode) permissionIndex = index;
    }
  }

  // Slash-command picker selections are not themselves recorded with the
  // chosen model/effort. If one is newer than the last assistant carrying the
  // effective value, the only safe recovery behavior is to block until a
  // subsequent assistant record makes the choice observable.
  const uncertainFields = [];
  if (modelCommandIndex > modelIndex) {
    model = null;
    uncertainFields.push("model");
  }
  if (effortCommandIndex > effortIndex) {
    effort = null;
    uncertainFields.push("effort");
  }
  if (permissionCommandIndex > permissionIndex) {
    permissionMode = null;
    uncertainFields.push("permissionMode");
  }
  return { model, effort, permissionMode, uncertainFields };
}

// `tolerateTrailingPartial` (a fork's build only): a final unterminated
// fragment is a record the CLI is still writing, so the read stops at the last
// complete line instead of failing closed. Resume and recovery keep the strict
// read, where a hidden settings change must block.
function transcriptState(spec, explicitRoot, { tolerateTrailingPartial = false } = {}) {
  const transcriptPath = trustedTranscriptPath(
    spec.provider,
    spec.sessionId,
    spec.transcriptPath,
    explicitRoot,
  );
  if (!transcriptPath) return null;

  if (spec.provider === "cursor" && isCursorStoreIdentityPath(transcriptPath)) {
    let stat;
    try {
      stat = fsSync.statSync(transcriptPath);
    } catch {
      return null;
    }
    return {
      transcriptPath,
      transcriptBytes: stat.size,
      transcriptCompleteBytes: stat.size,
      transcriptMtimeMs: stat.mtimeMs,
      settings: {},
      overflowed: false,
    };
  }

  const snapshot = readJsonlTailSnapshot(transcriptPath);
  if (!snapshot) return null;
  const records = snapshot.records;
  let settings = records.length
    ? spec.provider === "codex"
      ? extractCodexResumeSettings(records)
      : spec.provider === "cursor"
        ? {}
        : extractClaudeResumeSettings(records)
    : {};
  if (spec.provider === "claude" && !settings.permissionMode) {
    settings = {
      ...settings,
      uncertainFields: [
        ...new Set([
          ...(settings.uncertainFields || []),
          "permissionMode",
        ]),
      ],
    };
  }
  const missingEffectiveSettings =
    spec.provider !== "cursor" && (!settings.model || !settings.effort);
  return {
    transcriptPath,
    transcriptBytes: snapshot.transcriptBytes,
    transcriptCompleteBytes: snapshot.completeBytes,
    transcriptMtimeMs: snapshot.transcriptMtimeMs,
    settings,
    overflowed:
      missingEffectiveSettings ||
      (snapshot.truncatedRecord && !tolerateTrailingPartial),
  };
}

function applyTranscriptObservation(spec, state) {
  if (!state) return spec;
  const { uncertainFields = [], ...settings } = state.settings || {};
  const applied =
    spec.provider === "codex"
      ? settings
      : Object.fromEntries(
          Object.entries(settings).filter(([, setting]) => setting != null),
        );
  for (const field of uncertainFields) applied[field] = null;
  if (
    spec.provider === "codex" &&
    "cwd" in applied &&
    !("workspaceRoots" in applied) &&
    applied.cwd !== spec.cwd
  ) {
    // Roots the new records leave unknown carry over only for their own cwd.
    applied.workspaceRoots = [];
  }
  if (state.overflowed) {
    // More new data than the bounded parser can inspect means a slash/config
    // transition could be hidden in the discarded prefix. Model and effort are
    // non-negotiable, so fail closed rather than replaying stale values.
    applied.model = null;
    applied.effort = null;
    if (spec.provider === "codex") {
      applied.codexTranscriptSettingsUnknown = true;
    }
  }
  const settingsObserved = Object.keys(applied).length > 0;
  return normalizeAgentResume({
    ...spec,
    ...applied,
    transcriptPath: state.transcriptPath,
    transcriptBytes: state.transcriptBytes,
    transcriptCompleteBytes: state.transcriptCompleteBytes,
    transcriptMtimeMs: state.transcriptMtimeMs,
    settingsSource: settingsObserved ? "transcript" : spec.settingsSource,
    updatedAt: new Date().toISOString(),
  });
}

export function refreshAgentResumeFromTranscript(value, { transcriptRoot } = {}) {
  const spec = normalizeAgentResume(value);
  if (!spec?.sessionId || !spec.transcriptPath) return spec;
  const state = transcriptState(spec, transcriptRoot);
  if (!state) return spec;
  return applyTranscriptObservation(spec, state);
}

function transcriptUpdateSince(spec, explicitRoot, { tolerateTrailingPartial = false } = {}) {
  const transcriptPath = trustedTranscriptPath(
    spec.provider,
    spec.sessionId,
    spec.transcriptPath,
    explicitRoot,
  );
  if (!transcriptPath) return null;
  let stat;
  try {
    stat = fsSync.statSync(transcriptPath);
  } catch {
    return null;
  }
  if (spec.provider === "cursor" && isCursorStoreIdentityPath(transcriptPath)) {
    if (
      spec.transcriptBytes === stat.size &&
      spec.transcriptMtimeMs === stat.mtimeMs
    ) {
      return { kind: "unchanged" };
    }
    return {
      kind: "delta",
      transcriptPath,
      transcriptBytes: stat.size,
      transcriptCompleteBytes: stat.size,
      transcriptMtimeMs: stat.mtimeMs,
      settings: {},
      overflowed: false,
    };
  }
  if (
    spec.transcriptBytes === stat.size &&
    spec.transcriptMtimeMs === stat.mtimeMs
  ) {
    if (
      Number.isSafeInteger(spec.transcriptCompleteBytes) &&
      Number.isSafeInteger(spec.transcriptBytes) &&
      spec.transcriptCompleteBytes < spec.transcriptBytes
    ) {
      // A fork re-reads the whole bounded tail up to its last complete line:
      // the fragment left behind the durable fence may since have completed,
      // and the fence alone cannot say what it held.
      if (tolerateTrailingPartial) {
        return {
          kind: "full",
          state: transcriptState(spec, explicitRoot, { tolerateTrailingPartial }),
        };
      }
      return {
        kind: "delta",
        transcriptPath,
        transcriptBytes: stat.size,
        transcriptCompleteBytes: spec.transcriptCompleteBytes,
        transcriptMtimeMs: stat.mtimeMs,
        settings: {},
        overflowed: true,
      };
    }
    return { kind: "unchanged" };
  }

  if (
    Number.isSafeInteger(spec.transcriptBytes) &&
    stat.size > spec.transcriptBytes
  ) {
    const deltaStart = Number.isSafeInteger(spec.transcriptCompleteBytes)
      ? spec.transcriptCompleteBytes
      : spec.transcriptBytes;
    const delta = readJsonlRange(
      transcriptPath,
      deltaStart,
      stat.size,
    );
    const overflowed =
      delta == null ||
      (Boolean(delta?.truncatedRecord) && !tolerateTrailingPartial);
    const records = delta?.records || [];
    const settings = overflowed
      ? {}
      : spec.provider === "codex"
        ? extractCodexResumeSettings(records)
        : spec.provider === "cursor"
          ? {}
          : extractClaudeResumeSettings(records);
    return {
      kind: "delta",
      transcriptPath,
      transcriptBytes: stat.size,
      transcriptCompleteBytes: delta?.completeBytes ?? deltaStart,
      transcriptMtimeMs: stat.mtimeMs,
      settings,
      overflowed,
    };
  }

  // Legacy records, truncation, or in-place replacement have no trustworthy
  // append fence. Re-evaluate the bounded current tail as one authoritative
  // snapshot rather than mixing it with stale durable values.
  return {
    kind: "full",
    state: transcriptState(spec, explicitRoot, { tolerateTrailingPartial }),
  };
}

// Merge a root SessionStart/Stop payload. Returns null for malformed identity
// or an untrusted/mismatched transcript path; callers can then ignore the hook
// without damaging the previous durable record.
export function captureAgentResumeHook(
  previous,
  {
    provider,
    payload,
    fallbackCwd,
    transcriptRoot,
    codexThreadState,
  } = {},
) {
  if (!PROVIDERS.has(provider) || !payload || typeof payload !== "object") {
    return null;
  }
  const sessionId =
    cleanUuid(payload.session_id) || cleanUuid(payload.conversation_id);
  if (!sessionId) return null;

  let transcriptPath = null;
  const reportedIdentityPath =
    payload.transcript_path != null
      ? payload.transcript_path
      : payload.store_path;
  if (reportedIdentityPath != null) {
    transcriptPath = trustedTranscriptPath(
      provider,
      sessionId,
      reportedIdentityPath,
      transcriptRoot,
    );
    if (!transcriptPath) return null;
  } else if (provider === "cursor") {
    transcriptPath = findCursorStoreBySessionId(sessionId, transcriptRoot);
  }

  const old = normalizeAgentResume(previous);
  const sameSession =
    old?.provider === provider && old.sessionId === sessionId;
  // A new durable identity must be bound to the provider's trusted transcript.
  // Later hooks for that already-bound session may omit the convenience path,
  // but direct hook fields alone can never seed a resumable conversation.
  if (!sameSession && !transcriptPath) return null;
  const now = new Date().toISOString();
  let next = normalizeAgentResume({
    ...(sameSession ? old : {}),
    version: 1,
    provider,
    sessionId,
    transcriptPath: transcriptPath || (sameSession ? old.transcriptPath : null),
    cwd:
      cleanAbsolutePath(payload.cwd) ||
      (sameSession ? old.cwd : null) ||
      cleanAbsolutePath(fallbackCwd),
    model: cleanModel(payload.model) || (sameSession ? old.model : null),
    modelProvider:
      cleanConfigValue(
        payload.model_provider_id || payload.model_provider,
      ) ||
      (sameSession ? old.modelProvider : null),
    effort:
      cleanEffort(payload.effort) ||
      cleanEffort(payload.model_params?.effort) ||
      (sameSession ? old.effort : null),
    permissionMode:
      cleanPermissionMode(payload.permission_mode) ||
      (sameSession ? old.permissionMode : null),
    foregroundActive: true,
    hookSource: cleanSimple(payload.source)?.toLowerCase() || null,
    capturedAt: sameSession ? old.capturedAt || now : now,
    updatedAt: now,
    settingsSource: "hook",
  });

  next = refreshAgentResumeFromTranscript(next, { transcriptRoot });

  // Hook values are effective at the instant the hook fired and can be newer
  // than a concurrently-flushed JSONL tail (notably Claude Stop). Re-apply
  // those direct fields after transcript enrichment.
  next = normalizeAgentResume({
    ...next,
    model: cleanModel(payload.model) || next.model,
    modelProvider:
      cleanConfigValue(
        payload.model_provider_id || payload.model_provider,
      ) ||
      next.modelProvider,
    effort:
      cleanEffort(payload.effort) ||
      cleanEffort(payload.model_params?.effort) ||
      next.effort,
    permissionMode:
      cleanPermissionMode(payload.permission_mode) || next.permissionMode,
    updatedAt: now,
  });
  if (provider === "codex" && codexThreadState) {
    const observation = codexThreadObservation(
      next,
      codexThreadState,
      transcriptRoot,
    );
    next = observation.spec || next;
  }
  return next;
}

// One shell word (shellQuote, src/server/core/shell.js); the agents' name for it.
export function shellQuoteAgentArg(value) {
  return shellQuote(value);
}

export function shellJoinAgentArgv(argv) {
  return argv.map(shellQuoteAgentArg).join(" ");
}

function blocked(errorCode, spec) {
  return {
    ok: false,
    errorCode,
    spec,
    argv: null,
    command: null,
    assumedPermission: false,
    assumedMode: null,
  };
}

// A Claude fork's pre-minted id: a lowercase UUID (Claude takes an uppercase
// one verbatim, which would then differ from every id RV normalizes).
const FORK_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// `fork` (agent-fork.js only): build a NATIVE fork of the source conversation
// instead of resuming it. Claude: `--resume SRC --fork-session --session-id
// NEW` (fork.sessionId, minted by the caller; it must be a lowercase UUID
// other than SRC, since Claude silently accepts NEW === SRC and then appends to
// SRC's transcript). Codex: `fork … --no-daemon SRC` (Codex mints the id
// itself; `--no-daemon` keeps the app server in the TUI's own process, so lsof
// on the pane's pid still sees the fork's rollout and hooks run in its env).
// Cursor has no CLI fork. Codex 0.164 rejects an "untrusted" approval policy
// on every flag form, so a fork (like a resume) refuses it. A fork's build
// also reads the source transcript up to its last complete line (a mid-turn
// source may be writing one). The returned `spec` is the SOURCE's refreshed
// spec: a fork caller must never persist or claim it.
//
// `assumeYolo` (phase 0 increment 0.11; every caller passes config.js
// AGENT_RESUME_ASSUME_YOLO, the owner's =1): a permission mode that was never
// recorded, or one the CLI cannot replay exactly (a Codex managed profile, a
// Cursor mode that is not a known force), resumes in ask mode by default: no
// Claude permission flag, no Codex approval/sandbox flag (its configured
// default), Cursor `--trust` without `--force`, labelled "assumed-ask". With
// `assumeYolo` it takes the pre-0.11 bypass fallback, labelled "assumed-yolo".
// A recorded mode replays exactly either way. `assumedMode` says which
// fallback ran ("ask" | "yolo" | null); `assumedPermission` stays "full access
// was assumed" (the Fork answer's FE note says exactly that).
export function buildAgentResumeLaunch(
  value,
  { transcriptRoot, codexThreadState, fork = null, assumeYolo = false } = {},
) {
  const forking = fork != null;
  // Re-read only when the transcript changed after the last hook capture. This
  // preserves Claude Stop's direct effort/permission over a lagging, unchanged
  // JSONL while allowing later permission/model/effort records to supersede
  // those durable values. Legacy records have no fingerprint and refresh once.
  const durable = normalizeAgentResume(value);
  if (forking && durable?.provider === "cursor") {
    return blocked("fork-unsupported", durable);
  }
  const tolerateTrailingPartial = forking;
  const update = !durable?.sessionId
    ? null
    : forking && durable.codexTranscriptSettingsUnknown
      ? // An earlier read stopped at a partial line and poisoned the durable
        // spec; a fork re-reads the bounded tail to its last complete line.
        {
          kind: "full",
          state: transcriptState(durable, transcriptRoot, {
            tolerateTrailingPartial,
          }),
        }
      : transcriptUpdateSince(durable, transcriptRoot, {
          tolerateTrailingPartial,
        });
  let spec =
    durable?.transcriptPath && !update
      ? normalizeAgentResume({
          ...durable,
          model: null,
          effort: null,
          permissionMode: null,
        })
      : update?.kind === "delta"
      ? applyTranscriptObservation(durable, update)
      : update?.kind === "full"
        ? update.state
          ? applyTranscriptObservation(durable, update.state)
          : normalizeAgentResume({
              ...durable,
              model: null,
              effort: null,
              permissionMode: null,
            })
        : durable;
  if (spec?.provider === "codex") {
    const observation = codexThreadObservation(
      spec,
      codexThreadState,
      transcriptRoot,
    );
    if (!observation.spec) {
      return blocked(
        observation.errorCode,
        normalizeAgentResume({
          ...spec,
          model: null,
          effort: null,
        }),
      );
    }
    spec = observation.spec;
  }
  if (!spec?.foregroundActive) return blocked("inactive", spec);
  if (!spec.sessionId) return blocked("missing-session-id", spec);
  if (spec.provider !== "cursor") {
    if (!spec.model) return blocked("missing-model", spec);
    if (!spec.effort) return blocked("missing-effort", spec);
  }
  if (spec.provider === "codex" && !spec.modelProvider) {
    return blocked("missing-model-provider", spec);
  }
  let forkSessionId = null;
  if (forking && spec.provider === "claude") {
    forkSessionId =
      typeof fork.sessionId === "string" &&
      FORK_SESSION_ID_RE.test(fork.sessionId)
        ? fork.sessionId
        : null;
    if (!forkSessionId || forkSessionId === spec.sessionId) {
      return blocked("fork-invalid-id", spec);
    }
  }
  // Codex 0.164 rejects "untrusted" on every flag form (`-a`, `-c
  // approval_policy=`) and exits. No fallback may loosen the strictest mode a
  // user picked, so a resume refuses it exactly like a fork.
  if (spec.provider === "codex" && spec.approvalPolicy === "untrusted") {
    return blocked("unsupported-approval", spec);
  }

  let argv;
  // Which fallback an unrecorded or unreplayable permission mode takes: only
  // an explicit `true` is the owner's bypass, anything else fails closed.
  const fallbackMode = assumeYolo === true ? "yolo" : "ask";
  let assumedMode = null;
  if (spec.provider === "codex") {
    const configDefaultEffort = spec.effort === CODEX_CONFIG_DEFAULT_EFFORT;
    if (!configDefaultEffort && !CODEX_EFFORTS.has(spec.effort)) {
      return blocked("unsupported-effort", spec);
    }
    // The `-c` overrides go BEFORE `resume`: Codex (verified on 0.161.0)
    // discards every root-level `-c` once the subcommand carries its own,
    // which would drop the terminal's injected Stop/SessionStart hooks. A
    // `resume` with no `-c` of its own keeps them under every `codex` shell
    // function generation, including ones sourced before this fix (review
    // terminals live long). Later root `-c` wins, so these still beat ours.
    // A config-default effort passes none: the CLI's config decides again.
    argv = ["codex"];
    if (!configDefaultEffort) {
      argv.push("-c", `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
    }
    if (spec.modelProvider) {
      argv.push("-c", `model_provider=${JSON.stringify(spec.modelProvider)}`);
    }
    argv.push(forking ? "fork" : "resume", "--model", spec.model);
    if (spec.cwd) argv.push("-C", spec.cwd);
    for (const root of spec.workspaceRoots) {
      if (root !== spec.cwd) argv.push("--add-dir", root);
    }

    const yolo =
      (spec.permissionProfileType === "disabled" &&
        spec.approvalPolicy === "never") ||
      (spec.approvalPolicy === "never" &&
        spec.sandboxMode === "danger-full-access");
    if (yolo) {
      argv.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (
      CODEX_APPROVALS.has(spec.approvalPolicy) &&
      CODEX_SANDBOXES.has(spec.sandboxMode)
    ) {
      // Legacy/coarse profiles are exactly expressible on Codex's CLI. Prefer
      // the exact approval+sandbox pair even when the SQLite row also names
      // that coarse profile type.
      argv.push(
        "--ask-for-approval",
        spec.approvalPolicy,
        "--sandbox",
        spec.sandboxMode,
      );
    } else if (spec.permissionProfileType) {
      // Managed profiles carry granular filesystem/network rules that Codex's
      // coarse --sandbox flag cannot reproduce. Mark the fallback assumed
      // rather than claiming a broader/narrower coarse replay is exact: no
      // flag (Codex's configured default), or yolo with the owner's
      // `assumeYolo`.
      if (fallbackMode === "yolo") {
        argv.push("--dangerously-bypass-approvals-and-sandbox");
      }
      assumedMode = fallbackMode;
    } else if (spec.permissionMode === "bypassPermissions") {
      argv.push("--dangerously-bypass-approvals-and-sandbox");
    } else {
      // An older hook did not expose enough permission detail: the same
      // assumed fallback (the owner's `assumeYolo` keeps the expected
      // full-access operation).
      if (fallbackMode === "yolo") {
        argv.push("--dangerously-bypass-approvals-and-sandbox");
      }
      assumedMode = fallbackMode;
    }
    if (forking) argv.push("--no-daemon");
    argv.push(spec.sessionId);
  } else if (spec.provider === "cursor") {
    if (spec.effort && !CURSOR_EFFORTS.has(spec.effort)) {
      return blocked("unsupported-effort", spec);
    }
    argv = ["agent", "--resume", spec.sessionId];
    if (spec.cwd) argv.push("--workspace", spec.cwd);
    for (const root of spec.workspaceRoots) {
      if (root !== spec.cwd) argv.push("--add-dir", root);
    }
    if (spec.model) {
      const modelArg =
        spec.effort && CURSOR_EFFORTS.has(spec.effort)
          ? `${spec.model}[effort=${spec.effort}]`
          : spec.model;
      argv.push("--model", modelArg);
    }
    // `--trust` always: the session already ran in this workspace. `--force`
    // only for a known force mode, or as the owner's assumed fallback.
    const knownForce =
      spec.permissionMode === "force" ||
      spec.permissionMode === "yolo" ||
      spec.permissionMode === "bypassPermissions";
    if (!knownForce) assumedMode = fallbackMode;
    if (knownForce || fallbackMode === "yolo") argv.push("--force");
    argv.push("--trust");
  } else {
    if (!CLAUDE_EFFORTS.has(spec.effort)) {
      return blocked("unsupported-effort", spec);
    }
    argv = [
      "claude",
      "--resume",
      spec.sessionId,
      // Never `-n`: claude-session-service's account replay refuses an
      // unknown option; it already skips these three.
      ...(forking ? ["--fork-session", "--session-id", forkSessionId] : []),
      "--model",
      spec.model,
      "--effort",
      spec.effort,
    ];
    for (const root of spec.workspaceRoots) {
      if (root !== spec.cwd) argv.push("--add-dir", root);
    }
    if (spec.permissionMode === "bypassPermissions") {
      argv.push("--dangerously-skip-permissions");
    } else if (CLAUDE_PERMISSIONS.has(spec.permissionMode)) {
      argv.push(
        "--permission-mode",
        spec.permissionMode === "default" ? "manual" : spec.permissionMode,
      );
    } else {
      // No recorded (or an unrecognized) mode: Claude's own default (ask),
      // or yolo with the owner's `assumeYolo`.
      if (fallbackMode === "yolo") argv.push("--dangerously-skip-permissions");
      assumedMode = fallbackMode;
    }
  }

  return {
    ok: true,
    errorCode: null,
    spec: normalizeAgentResume({
      ...spec,
      settingsSource: assumedMode
        ? `assumed-${assumedMode}`
        : spec.settingsSource,
    }),
    argv,
    command: shellJoinAgentArgv(argv),
    cwd: spec.cwd,
    assumedPermission: assumedMode === "yolo",
    assumedMode,
    ...(forking ? { forkSessionId } : {}),
  };
}

export function publicAgentResume(value) {
  const spec = normalizeAgentResume(value);
  if (!spec) return null;
  const permission =
    spec.provider === "codex"
      ? spec.permissionProfileType === "disabled" ||
        (spec.approvalPolicy === "never" &&
          spec.sandboxMode === "danger-full-access")
        ? "yolo"
        : spec.permissionMode || spec.approvalPolicy
      : spec.permissionMode === "bypassPermissions"
        ? "dangerously-skip-permissions"
        : spec.permissionMode;
  return {
    provider: spec.provider,
    sessionId: spec.sessionId,
    foregroundActive: spec.foregroundActive,
    model: spec.model,
    effort: spec.effort,
    permission: permission || null,
    settingsSource: spec.settingsSource,
  };
}
