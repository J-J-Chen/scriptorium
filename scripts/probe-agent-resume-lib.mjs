// Focused, server-free regression probe for agent-resume.js.
//
// Synthetic Codex + Claude provider roots pin the security-sensitive contract:
// exact transcript identity/root checks, bounded tail extraction, effective
// model/effort/permission recovery, explicit resume argv, shell quoting, and
// fail-closed behavior when a non-negotiable setting is absent. An unrecorded
// permission mode resumes in ask mode ("assumed-ask") unless the owner's
// assumeYolo; every recorded mode replays identically either way, and server.js
// hands the flag to every resume path (a source check) (0.11).
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import {
  CODEX_CONFIG_DEFAULT_EFFORT,
  buildAgentResumeLaunch,
  captureAgentResumeHook,
  extractClaudeResumeSettings,
  extractCodexResumeSettings,
  normalizeAgentResume,
  publicAgentResume,
  readJsonlTail,
  readJsonlTailThrough,
  readJsonlTailThroughSnapshot,
  shellJoinAgentArgv,
  shellQuoteAgentArg,
} from "../agent-resume.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const TMP = tmpDir("agent-resume-lib");
const codexRoot = path.join(TMP, "codex-sessions");
const claudeRoot = path.join(TMP, "claude-projects");
fsSync.mkdirSync(codexRoot, { recursive: true });
fsSync.mkdirSync(claudeRoot, { recursive: true });

const CODEX_ID = "11111111-2222-4333-8444-555555555555";
const CLAUDE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const cwd = path.join(TMP, "work tree's $(literal)");
const addDir = path.join(TMP, "extra;still-literal");
fsSync.mkdirSync(cwd, { recursive: true });
fsSync.mkdirSync(addDir, { recursive: true });

function writeJsonl(filePath, records, { malformedPrefix = false } = {}) {
  const lines = records.map((record) => JSON.stringify(record));
  if (malformedPrefix) lines.unshift("{not valid json");
  // An incomplete concurrently-appended last record must not discard the
  // complete settings records before it.
  lines.push('{"type":"assistant","message":');
  fsSync.writeFileSync(filePath, `${lines.join("\n")}\n`);
}

function hasPair(args, flag, value) {
  return args.some(
    (argument, index) => argument === flag && args[index + 1] === value,
  );
}

function codexThreadState(
  {
    sessionId = CODEX_ID,
    transcriptPath = codexPath,
    model = "gpt-5.6-sol",
    effort = "ultra",
    modelProvider = "openai",
    approvalMode = "never",
    sandboxPolicy = { type: "disabled" },
    threadCwd = cwd,
    updatedAtMs = Date.now(),
  } = {},
) {
  return {
    id: sessionId,
    rolloutPath: transcriptPath,
    modelProvider,
    cwd: threadCwd,
    sandboxPolicy: JSON.stringify(sandboxPolicy),
    approvalMode,
    model,
    reasoningEffort: effort,
    updatedAtMs,
  };
}

// ---------------------------------------------------------------------------
// Codex: the last turn_context is the effective launch snapshot.
// ---------------------------------------------------------------------------
const codexPath = path.join(
  codexRoot,
  `rollout-2026-07-29T12-00-00-${CODEX_ID}.jsonl`,
);
writeJsonl(
  codexPath,
  [
    {
      type: "session_meta",
      payload: { id: CODEX_ID, cwd, model_provider: "openai" },
    },
    {
      type: "turn_context",
      payload: {
        cwd,
        workspace_roots: [cwd],
        model: "gpt-5.4",
        model_provider: "openai",
        effort: "high",
        approval_policy: "on-request",
        sandbox_policy: { type: "workspace-write" },
        permission_profile: { type: "managed" },
      },
    },
    { type: "event_msg", payload: { type: "agent_message", message: "done" } },
    {
      type: "turn_context",
      payload: {
        cwd,
        workspace_roots: [cwd, addDir],
        model: "gpt-5.6-sol",
        model_provider: "openai",
        effort: "ultra",
        approval_policy: "never",
        sandbox_policy: { type: "danger-full-access" },
        permission_profile: { type: "disabled" },
      },
    },
  ],
  { malformedPrefix: true },
);

const codexRecords = readJsonlTail(codexPath, 1024 * 1024);
const codexExtracted = extractCodexResumeSettings(codexRecords);
check(
  "Codex extraction uses the latest complete turn_context",
  codexExtracted.model === "gpt-5.6-sol" &&
    codexExtracted.effort === "ultra" &&
    codexExtracted.modelProvider === "openai",
  JSON.stringify(codexExtracted),
);
check(
  "Codex extraction recovers exact permission policy/profile",
  codexExtracted.approvalPolicy === "never" &&
    codexExtracted.sandboxMode === "danger-full-access" &&
    codexExtracted.permissionProfileType === "disabled",
  JSON.stringify(codexExtracted),
);
check(
  "Codex extraction recovers cwd plus all workspace roots",
  codexExtracted.cwd === cwd &&
    JSON.stringify(codexExtracted.workspaceRoots) ===
      JSON.stringify([cwd, addDir]),
  JSON.stringify(codexExtracted.workspaceRoots),
);

const codexCaptured = captureAgentResumeHook(null, {
  provider: "codex",
  transcriptRoot: codexRoot,
  fallbackCwd: "/must/not/win",
  codexThreadState: codexThreadState(),
  payload: {
    hook_event_name: "SessionStart",
    session_id: CODEX_ID,
    transcript_path: codexPath,
    cwd,
    model: "gpt-5.6-sol",
    permission_mode: "bypassPermissions",
    source: "startup",
  },
});
check(
  "Codex hook binds exact identity and enriches effort from its exact transcript",
  codexCaptured?.sessionId === CODEX_ID &&
    codexCaptured?.transcriptPath === fsSync.realpathSync(codexPath) &&
    codexCaptured?.model === "gpt-5.6-sol" &&
    codexCaptured?.effort === "ultra" &&
    codexCaptured?.foregroundActive === true,
  JSON.stringify(codexCaptured),
);
check(
  "Codex hook enrichment retains exact yolo and add-dir settings",
  codexCaptured?.approvalPolicy === "never" &&
    codexCaptured?.sandboxMode === "danger-full-access" &&
    codexCaptured?.permissionProfileType === "disabled" &&
    codexCaptured?.workspaceRoots.includes(addDir),
  JSON.stringify(codexCaptured),
);

const codexLaunch = buildAgentResumeLaunch(codexCaptured, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState(),
});
check(
  "Codex resume is buildable with no permission assumption",
  codexLaunch.ok === true && codexLaunch.assumedPermission === false,
  JSON.stringify(codexLaunch),
);
check(
  "Codex argv explicitly replays model and wrapper-overriding effort",
  codexLaunch.argv.includes("--model") &&
    codexLaunch.argv.includes("gpt-5.6-sol") &&
    codexLaunch.argv.includes('model_reasoning_effort="ultra"'),
  JSON.stringify(codexLaunch.argv),
);
check(
  "Codex argv explicitly replays cwd, add-dir, and yolo",
  codexLaunch.argv.includes("-C") &&
    codexLaunch.argv.includes(cwd) &&
    codexLaunch.argv.includes("--add-dir") &&
    codexLaunch.argv.includes(addDir) &&
    codexLaunch.argv.includes(
      "--dangerously-bypass-approvals-and-sandbox",
    ) &&
    codexLaunch.argv.at(-1) === CODEX_ID,
  JSON.stringify(codexLaunch.argv),
);
// Codex 0.161.0 keeps only the deepest subcommand level's `-c` set: a `-c`
// after `resume` would discard the terminal's root-injected hooks (2026-10-08).
check(
  "Codex argv keeps every -c at the root, none on the resume subcommand",
  codexLaunch.argv[0] === "codex" &&
    codexLaunch.argv[1] === "-c" &&
    codexLaunch.argv.lastIndexOf("-c") < codexLaunch.argv.indexOf("resume") &&
    codexLaunch.argv.includes('model_provider="openai"'),
  JSON.stringify(codexLaunch.argv),
);

const stateAheadOfJsonl = buildAgentResumeLaunch(codexCaptured, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    model: "gpt-5.7-state",
    effort: "high",
    modelProvider: "custom-provider",
  }),
});
check(
  "Codex thread state supersedes an idle picker change not yet present in JSONL",
  stateAheadOfJsonl.ok === true &&
    hasPair(stateAheadOfJsonl.argv, "--model", "gpt-5.7-state") &&
    stateAheadOfJsonl.argv.includes(
      'model_reasoning_effort="high"',
    ) &&
    stateAheadOfJsonl.argv.includes(
      'model_provider="custom-provider"',
    ),
  JSON.stringify(stateAheadOfJsonl),
);

const mismatchedThreadRow = buildAgentResumeLaunch(codexCaptured, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    transcriptPath: path.join(
      codexRoot,
      `other-${CODEX_ID}.jsonl`,
    ),
  }),
});
check(
  "Codex thread state must match the trusted rollout path",
  mismatchedThreadRow.ok === false &&
    mismatchedThreadRow.errorCode === "codex-state-unavailable",
  JSON.stringify(mismatchedThreadRow),
);

const STALE_CODEX_ID = "56565656-7878-4901-8def-414141414141";
const staleCodexPath = path.join(
  codexRoot,
  `rollout-stale-${STALE_CODEX_ID}.jsonl`,
);
const staleRecordAtMs = Date.now();
fsSync.writeFileSync(
  staleCodexPath,
  `${JSON.stringify({
    timestamp: new Date(staleRecordAtMs).toISOString(),
    type: "turn_context",
    payload: {
      cwd,
      model: "gpt-5.7-new",
      model_provider: "openai",
      effort: "high",
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`,
);
const staleCodexCapture = captureAgentResumeHook(null, {
  provider: "codex",
  transcriptRoot: codexRoot,
  payload: {
    session_id: STALE_CODEX_ID,
    transcript_path: staleCodexPath,
    cwd,
    model: "gpt-5.7-new",
  },
});
const staleThreadRowLaunch = buildAgentResumeLaunch(
  staleCodexCapture,
  {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({
      sessionId: STALE_CODEX_ID,
      transcriptPath: staleCodexPath,
      model: "gpt-5.4-old",
      effort: "medium",
      updatedAtMs: staleRecordAtMs - 1,
    }),
  },
);
check(
  "a complete Codex settings record newer than SQLite blocks stale recovery",
  staleCodexCapture?.codexTranscriptSettingsAtMs ===
      staleRecordAtMs &&
    staleThreadRowLaunch.ok === false &&
    staleThreadRowLaunch.errorCode === "codex-state-stale",
  JSON.stringify({
    capture: staleCodexCapture,
    launch: staleThreadRowLaunch,
  }),
);

const missingProviderLaunch = buildAgentResumeLaunch(codexCaptured, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({ modelProvider: "" }),
});
check(
  "a blank Codex thread provider blocks recovery",
  missingProviderLaunch.ok === false &&
    missingProviderLaunch.errorCode === "missing-model-provider",
  JSON.stringify(missingProviderLaunch),
);

const coarseCodexLaunch = buildAgentResumeLaunch(
  codexCaptured,
  {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({
      approvalMode: "on-request",
      sandboxPolicy: { type: "workspace-write" },
    }),
  },
);
check(
  "representable Codex approval and sandbox settings replay exactly",
  coarseCodexLaunch.ok === true &&
    coarseCodexLaunch.assumedPermission === false &&
    hasPair(
      coarseCodexLaunch.argv,
      "--ask-for-approval",
      "on-request",
    ) &&
    hasPair(coarseCodexLaunch.argv, "--sandbox", "workspace-write") &&
    !coarseCodexLaunch.argv.includes(
      "--dangerously-bypass-approvals-and-sandbox",
    ),
  JSON.stringify(coarseCodexLaunch),
);

const managedCodexSpec = normalizeAgentResume({
  ...codexCaptured,
  approvalPolicy: "on-request",
  sandboxMode: "workspace-write",
  permissionProfileType: "managed",
});
const managedCodexOptions = () => ({
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    approvalMode: "on-request",
    sandboxPolicy: {
      type: "managed",
      file_system: { type: "restricted", entries: [] },
      network: "restricted",
    },
  }),
});
// Phase 0 increment 0.11: the default (no assumeYolo, every stranger and probe)
// resumes an unreplayable mode in ask mode; the owner's assumeYolo keeps the
// pre-0.11 marked-yolo fallback byte for byte.
const managedCodexLaunch = buildAgentResumeLaunch(
  managedCodexSpec,
  managedCodexOptions(),
);
check(
  "unrepresentable managed Codex permissions resume in ask mode by default (no approval/sandbox flag, assumed-ask)",
  managedCodexLaunch.ok === true &&
    managedCodexLaunch.assumedPermission === false &&
    managedCodexLaunch.assumedMode === "ask" &&
    managedCodexLaunch.spec?.settingsSource === "assumed-ask" &&
    !managedCodexLaunch.argv.includes(
      "--dangerously-bypass-approvals-and-sandbox",
    ) &&
    !managedCodexLaunch.argv.includes("--ask-for-approval") &&
    !managedCodexLaunch.argv.includes("--sandbox") &&
    managedCodexLaunch.argv.at(-1) === CODEX_ID,
  JSON.stringify(managedCodexLaunch),
);
const managedCodexYolo = buildAgentResumeLaunch(managedCodexSpec, {
  ...managedCodexOptions(),
  assumeYolo: true,
});
check(
  "with assumeYolo, unrepresentable managed Codex permissions use the authorized marked-yolo fallback",
  managedCodexYolo.ok === true &&
    managedCodexYolo.assumedPermission === true &&
    managedCodexYolo.assumedMode === "yolo" &&
    managedCodexYolo.spec?.settingsSource === "assumed-yolo" &&
    managedCodexYolo.argv.includes(
      "--dangerously-bypass-approvals-and-sandbox",
    ) &&
    !managedCodexYolo.argv.includes("--sandbox") &&
    JSON.stringify(managedCodexYolo.argv.filter(
      (argument) => argument !== "--dangerously-bypass-approvals-and-sandbox",
    )) === JSON.stringify(managedCodexLaunch.argv),
  JSON.stringify(managedCodexYolo),
);
check(
  "only an explicit assumeYolo true takes the yolo fallback (a truthy non-boolean is ask)",
  ["1", 1, "true", {}].every((assumeYolo) => {
    const launch = buildAgentResumeLaunch(managedCodexSpec, {
      ...managedCodexOptions(),
      assumeYolo,
    });
    return launch.ok === true && launch.assumedMode === "ask" &&
      !launch.argv.includes("--dangerously-bypass-approvals-and-sandbox");
  }),
);
const missingDetailCodexSpec = normalizeAgentResume({
  ...codexCaptured,
  permissionMode: null,
  approvalPolicy: null,
  sandboxMode: null,
  permissionProfileType: null,
});
// A row with no approval mode and a sandbox policy of no known type: the
// "older hook did not expose enough permission detail" arm.
const missingDetailCodexState = () =>
  codexThreadState({ approvalMode: null, sandboxPolicy: {} });
const missingDetailAsk = buildAgentResumeLaunch(missingDetailCodexSpec, {
  transcriptRoot: codexRoot,
  codexThreadState: missingDetailCodexState(),
});
const missingDetailYolo = buildAgentResumeLaunch(missingDetailCodexSpec, {
  transcriptRoot: codexRoot,
  codexThreadState: missingDetailCodexState(),
  assumeYolo: true,
});
check(
  "Codex with no permission detail: ask by default (no flag), yolo only with assumeYolo",
  missingDetailAsk.ok === true &&
    missingDetailAsk.spec?.settingsSource === "assumed-ask" &&
    !missingDetailAsk.argv.includes("--dangerously-bypass-approvals-and-sandbox") &&
    !missingDetailAsk.argv.includes("--ask-for-approval") &&
    !missingDetailAsk.argv.includes("--sandbox") &&
    missingDetailYolo.ok === true &&
    missingDetailYolo.spec?.settingsSource === "assumed-yolo" &&
    missingDetailYolo.assumedPermission === true &&
    missingDetailYolo.argv.includes("--dangerously-bypass-approvals-and-sandbox"),
  JSON.stringify({ ask: missingDetailAsk, yolo: missingDetailYolo }),
);

const settingsEvent = extractCodexResumeSettings([
  {
    type: "session_meta",
    payload: {
      id: CODEX_ID,
      cwd,
      model_provider: "initial-provider",
    },
  },
  {
    type: "turn_context",
    payload: {
      cwd,
      model: "gpt-5.4",
      effort: "high",
      approval_policy: "on-request",
      sandbox_policy: { type: "workspace-write" },
      permission_profile: { type: "managed" },
    },
  },
  {
    type: "event_msg",
    payload: {
      type: "thread_settings_applied",
      thread_settings: {
        cwd,
        model: "gpt-5.6-terra",
        model_provider_id: "custom-provider",
        reasoning_effort: "xhigh",
        approval_policy: "never",
        permission_profile: { type: "disabled" },
      },
    },
  },
]);
check(
  "Codex thread_settings_applied immediately supersedes mutable non-negotiables",
  settingsEvent.model === "gpt-5.6-terra" &&
    settingsEvent.modelProvider === "custom-provider" &&
    settingsEvent.effort === "xhigh" &&
    settingsEvent.approvalPolicy === "never" &&
    settingsEvent.permissionProfileType === "disabled" &&
    settingsEvent.sandboxMode === "danger-full-access",
  JSON.stringify(settingsEvent),
);

// A newest context that lacks a non-negotiable field is UNKNOWN. It must not
// silently borrow that value from an older turn whose settings may be stale.
const missingCodexPath = path.join(
  codexRoot,
  `rollout-2026-07-29T12-01-00-99999999-8888-4777-8666-555555555555.jsonl`,
);
writeJsonl(missingCodexPath, [
  {
    type: "turn_context",
    payload: { model: "gpt-5.4", effort: "high", cwd },
  },
  {
    type: "turn_context",
    payload: {
      cwd,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
    },
  },
]);
const missingCodex = extractCodexResumeSettings(
  readJsonlTail(missingCodexPath),
);
check(
  "a latest Codex settings block missing model/effort stays unknown",
  missingCodex.model === null && missingCodex.effort === null,
  JSON.stringify(missingCodex),
);

// ---------------------------------------------------------------------------
// Claude: last non-synthetic assistant model/effort + permission-mode records.
// ---------------------------------------------------------------------------
const claudePath = path.join(claudeRoot, `${CLAUDE_ID}.jsonl`);
writeJsonl(
  claudePath,
  [
    {
      type: "assistant",
      sessionId: CLAUDE_ID,
      effort: "high",
      message: { model: "claude-sonnet-4-6" },
    },
    {
      type: "permission-mode",
      sessionId: CLAUDE_ID,
      permissionMode: "bypassPermissions",
    },
    {
      type: "assistant",
      sessionId: CLAUDE_ID,
      effort: "xhigh",
      message: { model: "claude-opus-4-8" },
    },
    {
      type: "assistant",
      sessionId: CLAUDE_ID,
      effort: null,
      message: { model: "<synthetic>" },
    },
  ],
  { malformedPrefix: true },
);

const claudeExtracted = extractClaudeResumeSettings(
  readJsonlTail(claudePath),
);
check(
  "Claude extraction skips synthetic assistants and finds latest real model/effort",
  claudeExtracted.model === "claude-opus-4-8" &&
    claudeExtracted.effort === "xhigh",
  JSON.stringify(claudeExtracted),
);
check(
  "Claude extraction recovers the effective permission mode",
  claudeExtracted.permissionMode === "bypassPermissions",
  JSON.stringify(claudeExtracted),
);

const claudeStarted = captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  fallbackCwd: "/must/not/win",
  payload: {
    hook_event_name: "SessionStart",
    session_id: CLAUDE_ID,
    transcript_path: claudePath,
    cwd,
    model: "claude-opus-4-8",
    permission_mode: "bypassPermissions",
    source: "startup",
  },
});
check(
  "Claude SessionStart binds identity/model and enriches transcript effort",
  claudeStarted?.sessionId === CLAUDE_ID &&
    claudeStarted?.model === "claude-opus-4-8" &&
    claudeStarted?.effort === "xhigh" &&
    claudeStarted?.permissionMode === "bypassPermissions",
  JSON.stringify(claudeStarted),
);

// Stop hook values are newer than a potentially lagging transcript. Direct
// effort/permission must win while the prior SessionStart model remains.
const claudeStopped = captureAgentResumeHook(claudeStarted, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    hook_event_name: "Stop",
    session_id: CLAUDE_ID,
    transcript_path: claudePath,
    cwd,
    effort: { level: "max" },
    permission_mode: "default",
    source: "resume",
  },
});
check(
  "Claude Stop direct effort/permission outrank a lagging transcript",
  claudeStopped?.model === "claude-opus-4-8" &&
    claudeStopped?.effort === "max" &&
    claudeStopped?.permissionMode === "default",
  JSON.stringify(claudeStopped),
);

const claudeWithRoots = normalizeAgentResume({
  ...claudeStopped,
  workspaceRoots: [cwd, addDir],
});
const claudeLaunch = buildAgentResumeLaunch(claudeWithRoots, {
  transcriptRoot: claudeRoot,
});
check(
  "an unchanged Claude transcript preserves direct Stop effort/permission",
  claudeLaunch.ok === true &&
    claudeLaunch.argv.includes("--resume") &&
    claudeLaunch.argv.includes(CLAUDE_ID) &&
    claudeLaunch.argv.includes("--model") &&
    claudeLaunch.argv.includes("claude-opus-4-8") &&
    claudeLaunch.argv.includes("--effort") &&
    claudeLaunch.argv.includes("max") &&
    claudeLaunch.argv.includes("--permission-mode") &&
    claudeLaunch.argv.includes("manual"),
  JSON.stringify(claudeLaunch.argv),
);
fsSync.appendFileSync(
  claudePath,
  `${JSON.stringify({
    type: "system",
    subtype: "stop_hook_summary",
    sessionId: CLAUDE_ID,
  })}\n`,
);
const claudeAfterUnrelatedAppend = buildAgentResumeLaunch(claudeWithRoots, {
  transcriptRoot: claudeRoot,
});
check(
  "an unrelated post-hook append cannot revive lagging Claude settings",
  claudeAfterUnrelatedAppend.ok === true &&
    hasPair(claudeAfterUnrelatedAppend.argv, "--effort", "max") &&
    hasPair(
      claudeAfterUnrelatedAppend.argv,
      "--permission-mode",
      "manual",
    ),
  JSON.stringify(claudeAfterUnrelatedAppend.argv),
);
check(
  "Claude argv explicitly replays additional workspace roots",
  claudeLaunch.argv.includes("--add-dir") &&
    claudeLaunch.argv.includes(addDir),
  JSON.stringify(claudeLaunch.argv),
);
check(
  "Claude launch returns the exact shell cwd separately from quoted agent argv",
  claudeLaunch.cwd === cwd &&
    !claudeLaunch.command.includes(`cd -- ${shellQuoteAgentArg(cwd)}`),
  JSON.stringify({ cwd: claudeLaunch.cwd, command: claudeLaunch.command }),
);

// A transcript that ADVANCED after hook capture is newer evidence. Its latest
// assistant and permission-mode records must replace the durable hook snapshot
// as a unit; the unchanged case above is the inverse and keeps direct Stop data.
const LAGGED_CLAUDE_ID = "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa";
const laggedClaudePath = path.join(
  claudeRoot,
  `${LAGGED_CLAUDE_ID}.jsonl`,
);
fsSync.writeFileSync(
  laggedClaudePath,
  `${JSON.stringify({
    type: "assistant",
    sessionId: LAGGED_CLAUDE_ID,
    effort: "xhigh",
    message: { model: "claude-sonnet-4-6" },
  })}\n${JSON.stringify({
    type: "permission-mode",
    sessionId: LAGGED_CLAUDE_ID,
    permissionMode: "bypassPermissions",
  })}\n`,
);
const laggedStart = captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    session_id: LAGGED_CLAUDE_ID,
    transcript_path: laggedClaudePath,
    cwd,
    model: "claude-sonnet-4-6",
    permission_mode: "bypassPermissions",
    source: "startup",
  },
});
const laggedStop = captureAgentResumeHook(laggedStart, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    session_id: LAGGED_CLAUDE_ID,
    transcript_path: laggedClaudePath,
    cwd,
    effort: { level: "max" },
    permission_mode: "default",
  },
});
fsSync.appendFileSync(
  laggedClaudePath,
  `${JSON.stringify({
    type: "assistant",
    sessionId: LAGGED_CLAUDE_ID,
    effort: "high",
    message: { model: "claude-opus-4-8" },
  })}\n${JSON.stringify({
    type: "permission-mode",
    sessionId: LAGGED_CLAUDE_ID,
    permissionMode: "acceptEdits",
  })}\n`,
);
const laggedLaunch = buildAgentResumeLaunch(laggedStop, {
  transcriptRoot: claudeRoot,
});
check(
  "an advanced Claude transcript overrides older hook model/effort/permission",
  laggedLaunch.ok === true &&
    laggedLaunch.argv.includes("claude-opus-4-8") &&
    laggedLaunch.argv.includes("high") &&
    laggedLaunch.argv.includes("--permission-mode") &&
    laggedLaunch.argv.includes("acceptEdits") &&
    !laggedLaunch.argv.includes("max") &&
    !laggedLaunch.argv.includes("manual") &&
    !laggedLaunch.argv.includes("--dangerously-skip-permissions"),
  JSON.stringify(laggedLaunch.argv),
);

const REPLACED_CLAUDE_ID = "abababab-cdcd-4efe-8123-454545454545";
const replacedClaudePath = path.join(
  claudeRoot,
  `${REPLACED_CLAUDE_ID}.jsonl`,
);
fsSync.writeFileSync(
  replacedClaudePath,
  `${[
  {
    type: "assistant",
    sessionId: REPLACED_CLAUDE_ID,
    effort: "high",
    message: { model: "claude-opus-4-8" },
  },
  {
    type: "permission-mode",
    sessionId: REPLACED_CLAUDE_ID,
    permissionMode: "manual",
  },
  ].map((record) => JSON.stringify(record)).join("\n")}\n`,
);
const beforeClaudeReplacement = captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    session_id: REPLACED_CLAUDE_ID,
    transcript_path: replacedClaudePath,
    cwd,
    model: "claude-opus-4-8",
    effort: { level: "high" },
    permission_mode: "manual",
  },
});
fsSync.writeFileSync(
  replacedClaudePath,
  `${[
  {
    type: "assistant",
    sessionId: REPLACED_CLAUDE_ID,
    effort: "high",
    message: { model: "claude-opus-4-8" },
  },
  ].map((record) => JSON.stringify(record)).join("\n")}\n`,
);
const afterClaudeReplacement = buildAgentResumeLaunch(
  beforeClaudeReplacement,
  { transcriptRoot: claudeRoot },
);
check(
  "a replaced Claude transcript cannot retain hidden stale permission evidence (ask by default)",
  afterClaudeReplacement.ok === true &&
    afterClaudeReplacement.assumedPermission === false &&
    afterClaudeReplacement.assumedMode === "ask" &&
    afterClaudeReplacement.spec?.permissionMode === null &&
    afterClaudeReplacement.spec?.settingsSource === "assumed-ask" &&
    !afterClaudeReplacement.argv.includes("--dangerously-skip-permissions") &&
    !afterClaudeReplacement.argv.includes("--permission-mode") &&
    !afterClaudeReplacement.argv.includes("manual"),
  JSON.stringify(afterClaudeReplacement),
);
const afterClaudeReplacementYolo = buildAgentResumeLaunch(
  beforeClaudeReplacement,
  { transcriptRoot: claudeRoot, assumeYolo: true },
);
check(
  "a replaced Claude transcript with assumeYolo takes the marked-yolo fallback",
  afterClaudeReplacementYolo.ok === true &&
    afterClaudeReplacementYolo.assumedPermission === true &&
    afterClaudeReplacementYolo.spec?.permissionMode === null &&
    afterClaudeReplacementYolo.spec?.settingsSource === "assumed-yolo" &&
    afterClaudeReplacementYolo.argv.at(-1) === "--dangerously-skip-permissions",
  JSON.stringify(afterClaudeReplacementYolo),
);

// A slash-command record after the last real assistant proves only that the
// setting CHANGED, not what it changed TO. The old assistant value is stale:
// expose null so launch fails on the non-negotiable field. Model and effort use
// separate fixtures so each missing-* block is observable.
const MODEL_COMMAND_ID = "12121212-3434-4567-8abc-909090909090";
const modelCommandPath = path.join(claudeRoot, `${MODEL_COMMAND_ID}.jsonl`);
fsSync.writeFileSync(
  modelCommandPath,
  `${JSON.stringify({
    type: "assistant",
    sessionId: MODEL_COMMAND_ID,
    effort: "high",
    message: { model: "claude-sonnet-4-6" },
  })}\n${JSON.stringify({
    type: "permission-mode",
    sessionId: MODEL_COMMAND_ID,
    permissionMode: "default",
  })}\n`,
);
const beforeModelCommand = captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    session_id: MODEL_COMMAND_ID,
    transcript_path: modelCommandPath,
    cwd,
    model: "claude-sonnet-4-6",
    effort: { level: "high" },
    permission_mode: "default",
  },
});
fsSync.appendFileSync(
  modelCommandPath,
  `${JSON.stringify({
    type: "user",
    sessionId: MODEL_COMMAND_ID,
    isSidechain: false,
    timestamp: "2026-07-29T18:00:01.000Z",
    message: {
      role: "user",
      content:
        "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>",
    },
  })}\n`,
);
const modelCommandExtracted = extractClaudeResumeSettings(
  readJsonlTail(modelCommandPath),
);
const modelCommandLaunch = buildAgentResumeLaunch(beforeModelCommand, {
  transcriptRoot: claudeRoot,
});
check(
  "a root /model newer than the last assistant invalidates stale transcript model",
  modelCommandExtracted.model === null &&
    modelCommandExtracted.effort === "high" &&
    modelCommandLaunch.ok === false &&
    modelCommandLaunch.errorCode === "missing-model" &&
    modelCommandLaunch.spec?.model === null,
  JSON.stringify({
    extracted: modelCommandExtracted,
    errorCode: modelCommandLaunch.errorCode,
    spec: modelCommandLaunch.spec,
  }),
);

const EFFORT_COMMAND_ID = "23232323-4545-4678-8bcd-101010101010";
const effortCommandPath = path.join(claudeRoot, `${EFFORT_COMMAND_ID}.jsonl`);
fsSync.writeFileSync(
  effortCommandPath,
  `${JSON.stringify({
    type: "assistant",
    sessionId: EFFORT_COMMAND_ID,
    effort: "xhigh",
    message: { model: "claude-opus-4-8" },
  })}\n${JSON.stringify({
    type: "permission-mode",
    sessionId: EFFORT_COMMAND_ID,
    permissionMode: "bypassPermissions",
  })}\n`,
);
const beforeEffortCommand = captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    session_id: EFFORT_COMMAND_ID,
    transcript_path: effortCommandPath,
    cwd,
    model: "claude-opus-4-8",
    effort: { level: "xhigh" },
    permission_mode: "bypassPermissions",
  },
});
fsSync.appendFileSync(
  effortCommandPath,
  `${JSON.stringify({
    type: "user",
    sessionId: EFFORT_COMMAND_ID,
    isSidechain: false,
    timestamp: "2026-07-29T18:00:02.000Z",
    message: {
      role: "user",
      content:
        "<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args></command-args>",
    },
  })}\n`,
);
const effortCommandExtracted = extractClaudeResumeSettings(
  readJsonlTail(effortCommandPath),
);
const effortCommandLaunch = buildAgentResumeLaunch(beforeEffortCommand, {
  transcriptRoot: claudeRoot,
});
check(
  "a root /effort newer than the last assistant invalidates stale transcript effort",
  effortCommandExtracted.model === "claude-opus-4-8" &&
    effortCommandExtracted.effort === null &&
    effortCommandLaunch.ok === false &&
    effortCommandLaunch.errorCode === "missing-effort" &&
    effortCommandLaunch.spec?.effort === null,
  JSON.stringify({
    extracted: effortCommandExtracted,
    errorCode: effortCommandLaunch.errorCode,
    spec: effortCommandLaunch.spec,
  }),
);

// Codex turn_context is a whole effective snapshot. Once a newer context is
// present, absent non-negotiable fields must CLEAR the durable older values
// instead of being filtered out as null during refresh.
const INCOMPLETE_CODEX_ID = "34343434-5656-4789-8def-202020202020";
const incompleteCodexPath = path.join(
  codexRoot,
  `rollout-2026-07-29T12-02-00-${INCOMPLETE_CODEX_ID}.jsonl`,
);
fsSync.writeFileSync(
  incompleteCodexPath,
  `${JSON.stringify({
    type: "turn_context",
    payload: {
      cwd,
      workspace_roots: [cwd],
      model: "gpt-5.6-sol",
      effort: "ultra",
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`,
);
const completeCodexCapture = captureAgentResumeHook(null, {
  provider: "codex",
  transcriptRoot: codexRoot,
  payload: {
    session_id: INCOMPLETE_CODEX_ID,
    transcript_path: incompleteCodexPath,
    cwd,
    model: "gpt-5.6-sol",
    permission_mode: "bypassPermissions",
  },
});
fsSync.appendFileSync(
  incompleteCodexPath,
  `${JSON.stringify({
    type: "turn_context",
    payload: {
      cwd,
      workspace_roots: [cwd],
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`,
);
const incompleteCodexLaunch = buildAgentResumeLaunch(completeCodexCapture, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    sessionId: INCOMPLETE_CODEX_ID,
    transcriptPath: incompleteCodexPath,
    model: null,
    effort: null,
  }),
});
check(
  "a latest incomplete Codex context clears durable model/effort and blocks launch",
  completeCodexCapture?.model === "gpt-5.6-sol" &&
    completeCodexCapture?.effort === "ultra" &&
    incompleteCodexLaunch.ok === false &&
    incompleteCodexLaunch.errorCode === "missing-model" &&
    incompleteCodexLaunch.spec?.model === null &&
    incompleteCodexLaunch.spec?.effort === null,
  JSON.stringify({
    errorCode: incompleteCodexLaunch.errorCode,
    spec: incompleteCodexLaunch.spec,
  }),
);

// The durable byte fence must stop before an unterminated JSON object. When
// that same object finishes later, launch-time refresh re-reads it from its
// beginning rather than starting in the middle and missing changed settings.
const PARTIAL_CODEX_ID = "45454545-6767-489a-8abc-303030303030";
const partialCodexPath = path.join(
  codexRoot,
  `rollout-2026-07-29T12-03-00-${PARTIAL_CODEX_ID}.jsonl`,
);
const partialInitial = JSON.stringify({
  type: "turn_context",
  payload: {
    cwd,
    workspace_roots: [cwd],
    model: "gpt-5.4",
    effort: "high",
    approval_policy: "never",
    sandbox_policy: { type: "danger-full-access" },
    permission_profile: { type: "disabled" },
  },
});
const partialNext = JSON.stringify({
  type: "turn_context",
  payload: {
    cwd,
    workspace_roots: [cwd],
    model: "gpt-5.6-sol",
    effort: "ultra",
    approval_policy: "on-request",
    sandbox_policy: { type: "workspace-write" },
    permission_profile: { type: "managed" },
  },
});
const partialSplit = Math.floor(partialNext.length / 2);
fsSync.writeFileSync(
  partialCodexPath,
  `${partialInitial}\n${partialNext.slice(0, partialSplit)}`,
);
const partialCodexCapture = captureAgentResumeHook(null, {
  provider: "codex",
  transcriptRoot: codexRoot,
  payload: {
    session_id: PARTIAL_CODEX_ID,
    transcript_path: partialCodexPath,
    cwd,
    model: "gpt-5.4",
  },
});
const strandedPartialLaunch = buildAgentResumeLaunch(partialCodexCapture, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    sessionId: PARTIAL_CODEX_ID,
    transcriptPath: partialCodexPath,
    model: null,
    effort: null,
  }),
});
check(
  "an unterminated settings record already present at capture blocks recovery",
  strandedPartialLaunch.ok === false &&
    strandedPartialLaunch.errorCode ===
      "codex-transcript-settings-unknown" &&
    strandedPartialLaunch.spec?.model === null &&
    strandedPartialLaunch.spec?.effort === null,
  JSON.stringify(strandedPartialLaunch),
);
fsSync.appendFileSync(
  partialCodexPath,
  `${partialNext.slice(partialSplit)}\n`,
);
const completedPartialLaunch = buildAgentResumeLaunch(partialCodexCapture, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    sessionId: PARTIAL_CODEX_ID,
    transcriptPath: partialCodexPath,
    model: "gpt-5.6-sol",
    effort: "ultra",
    approvalMode: "on-request",
    sandboxPolicy: { type: "workspace-write" },
  }),
});
check(
  "a completed JSONL record is reconciled to Codex's authoritative thread row",
  completedPartialLaunch.ok === true &&
    hasPair(completedPartialLaunch.argv, "--model", "gpt-5.6-sol") &&
    completedPartialLaunch.argv.includes(
      'model_reasoning_effort="ultra"',
    ) &&
    completedPartialLaunch.assumedPermission === false &&
    hasPair(
      completedPartialLaunch.argv,
      "--ask-for-approval",
      "on-request",
    ) &&
    hasPair(
      completedPartialLaunch.argv,
      "--sandbox",
      "workspace-write",
    ),
  JSON.stringify({
    capture: partialCodexCapture,
    launch: completedPartialLaunch,
  }),
);
fsSync.appendFileSync(
  partialCodexPath,
  '{"type":"turn_context","payload":{"model":"gpt-5.4"',
);
const appendedPartialLaunch = buildAgentResumeLaunch(
  completedPartialLaunch.spec,
  {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({
      sessionId: PARTIAL_CODEX_ID,
      transcriptPath: partialCodexPath,
      model: "gpt-5.6-sol",
      effort: "ultra",
      approvalMode: "on-request",
      sandboxPolicy: { type: "workspace-write" },
    }),
  },
);
check(
  "an incomplete JSONL append blocks instead of trusting the prior thread row",
  appendedPartialLaunch.ok === false &&
    appendedPartialLaunch.errorCode ===
      "codex-transcript-settings-unknown" &&
    appendedPartialLaunch.spec?.codexTranscriptSettingsUnknown === true,
  JSON.stringify(appendedPartialLaunch),
);

const OVERFLOW_CODEX_ID = "67676767-8989-4a12-8abc-525252525252";
const overflowCodexPath = path.join(
  codexRoot,
  `rollout-overflow-${OVERFLOW_CODEX_ID}.jsonl`,
);
const overflowInitialAtMs = Date.now();
fsSync.writeFileSync(
  overflowCodexPath,
  `${JSON.stringify({
    timestamp: new Date(overflowInitialAtMs).toISOString(),
    type: "turn_context",
    payload: {
      cwd,
      model: "gpt-5.4",
      model_provider: "openai",
      effort: "high",
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`,
);
const overflowCodexCapture = captureAgentResumeHook(null, {
  provider: "codex",
  transcriptRoot: codexRoot,
  payload: {
    session_id: OVERFLOW_CODEX_ID,
    transcript_path: overflowCodexPath,
    cwd,
    model: "gpt-5.4",
  },
});
fsSync.appendFileSync(
  overflowCodexPath,
  Buffer.alloc(33 * 1024 * 1024, 0x20),
);
fsSync.appendFileSync(
  overflowCodexPath,
  `\n${JSON.stringify({
    timestamp: new Date(overflowInitialAtMs + 1000).toISOString(),
    type: "turn_context",
    payload: {
      cwd,
      model: "gpt-5.7-unseen",
      model_provider: "openai",
      effort: "ultra",
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
    },
  })}\n`,
);
const overflowCodexLaunch = buildAgentResumeLaunch(
  overflowCodexCapture,
  {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({
      sessionId: OVERFLOW_CODEX_ID,
      transcriptPath: overflowCodexPath,
      model: "gpt-5.4",
      effort: "high",
      updatedAtMs: overflowInitialAtMs,
    }),
  },
);
check(
  "an oversized unseen Codex delta blocks rather than trusting stale SQLite",
  overflowCodexLaunch.ok === false &&
    overflowCodexLaunch.errorCode ===
      "codex-transcript-settings-unknown" &&
    overflowCodexLaunch.spec?.codexTranscriptSettingsUnknown === true,
  JSON.stringify(overflowCodexLaunch),
);

// ---------------------------------------------------------------------------
// Fail-closed identity/settings behavior.
// ---------------------------------------------------------------------------
const wrongIdentityPath = path.join(
  codexRoot,
  "rollout-2026-07-29T00-00-00-12345678-1234-4234-8234-123456789abc.jsonl",
);
fsSync.copyFileSync(codexPath, wrongIdentityPath);
check(
  "a transcript filename that does not match the hook session is rejected",
  captureAgentResumeHook(null, {
    provider: "codex",
    transcriptRoot: codexRoot,
    payload: {
      session_id: CODEX_ID,
      transcript_path: wrongIdentityPath,
      cwd,
      model: "gpt-5.6-sol",
    },
  }) === null,
);
check(
  "a transcript outside the configured provider root is rejected",
  captureAgentResumeHook(null, {
    provider: "codex",
    transcriptRoot: codexRoot,
    payload: {
      session_id: CODEX_ID,
      transcript_path: path.join(TMP, `outside-${CODEX_ID}.jsonl`),
      cwd,
      model: "gpt-5.6-sol",
    },
  }) === null,
);
check(
  "malformed hook identity is ignored without throwing",
  captureAgentResumeHook(codexCaptured, {
    provider: "codex",
    transcriptRoot: codexRoot,
    payload: { session_id: "'; rm -rf /; #", transcript_path: codexPath },
  }) === null,
);

const missingModel = normalizeAgentResume({
  ...codexCaptured,
  model: null,
  effort: "ultra",
});
const missingEffort = normalizeAgentResume({
  ...codexCaptured,
  model: "gpt-5.6-sol",
  effort: null,
});
check(
  "resume is blocked when exact model is unavailable",
  buildAgentResumeLaunch(missingModel, {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({ model: null }),
  }).errorCode === "missing-model",
);
check(
  "resume is blocked when exact effort is unavailable",
  buildAgentResumeLaunch(missingEffort, {
    transcriptRoot: codexRoot,
    codexThreadState: codexThreadState({ effort: null }),
  }).errorCode === "missing-effort",
);

const assumedClaude = normalizeAgentResume({
  ...claudeStarted,
  permissionMode: null,
  transcriptPath: null,
});
const assumedClaudeLaunch = buildAgentResumeLaunch(assumedClaude);
check(
  "missing legacy permission metadata resumes Claude in ask mode by default (no permission flag, assumed-ask)",
  assumedClaudeLaunch.ok === true &&
    assumedClaudeLaunch.assumedPermission === false &&
    assumedClaudeLaunch.assumedMode === "ask" &&
    !assumedClaudeLaunch.argv.includes("--dangerously-skip-permissions") &&
    !assumedClaudeLaunch.argv.includes("--permission-mode") &&
    assumedClaudeLaunch.spec.settingsSource === "assumed-ask",
  JSON.stringify(assumedClaudeLaunch),
);
check(
  "an assumed-ask record keeps its label through normalizeAgentResume and publicAgentResume",
  normalizeAgentResume(assumedClaudeLaunch.spec)?.settingsSource === "assumed-ask" &&
    normalizeAgentResume(JSON.parse(JSON.stringify(assumedClaudeLaunch.spec)))?.settingsSource === "assumed-ask" &&
    publicAgentResume(assumedClaudeLaunch.spec)?.settingsSource === "assumed-ask",
  JSON.stringify(assumedClaudeLaunch.spec),
);
const assumedClaudeYolo = buildAgentResumeLaunch(assumedClaude, { assumeYolo: true });
check(
  "missing legacy permission metadata with assumeYolo uses the explicitly-authorized yolo assumption",
  assumedClaudeYolo.ok === true &&
    assumedClaudeYolo.assumedPermission === true &&
    assumedClaudeYolo.assumedMode === "yolo" &&
    assumedClaudeYolo.argv.at(-1) === "--dangerously-skip-permissions" &&
    JSON.stringify(assumedClaudeYolo.argv.slice(0, -1)) === JSON.stringify(assumedClaudeLaunch.argv) &&
    assumedClaudeYolo.spec.settingsSource === "assumed-yolo",
  JSON.stringify(assumedClaudeYolo),
);
check(
  "an old assumed-yolo record still parses, and an unknown label is still dropped",
  normalizeAgentResume({ ...assumedClaude, settingsSource: "assumed-yolo" })?.settingsSource === "assumed-yolo" &&
    normalizeAgentResume({ ...assumedClaude, settingsSource: "assumed-maybe" })?.settingsSource === null,
);
check(
  "an unrecognized Claude permission mode is an assumed mode too (ask by default, yolo with assumeYolo)",
  (() => {
    const odd = normalizeAgentResume({ ...assumedClaude, permissionMode: "notARealMode" });
    const ask = buildAgentResumeLaunch(odd);
    const yolo = buildAgentResumeLaunch(odd, { assumeYolo: true });
    return ask.ok && ask.spec.settingsSource === "assumed-ask" &&
      !ask.argv.includes("--permission-mode") && !ask.argv.includes("--dangerously-skip-permissions") &&
      yolo.ok && yolo.spec.settingsSource === "assumed-yolo" && yolo.argv.at(-1) === "--dangerously-skip-permissions";
  })(),
);

// ---------------------------------------------------------------------------
// Cursor: conversation UUID + process-open store.db. Model/effort live on the
// backend conversation; --resume <uuid> is the exact restore. Never invent
// them from the global CLI config.
// ---------------------------------------------------------------------------
const CURSOR_ID = "9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a";
const cursorChatRoot = path.join(TMP, "cursor-chats");
const cursorStore = path.join(
  cursorChatRoot,
  "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
  CURSOR_ID,
  "store.db",
);
fsSync.mkdirSync(path.dirname(cursorStore), { recursive: true });
fsSync.writeFileSync(cursorStore, "");
fsSync.writeFileSync(
  path.join(path.dirname(cursorStore), "meta.json"),
  JSON.stringify({ cwd, schemaVersion: 1 }),
);

check(
  "an unrecognized provider cannot persist a resume claim",
  normalizeAgentResume({
    provider: "gemini",
    sessionId: CURSOR_ID,
    foregroundActive: true,
  }) === null,
);

const cursorCaptured = captureAgentResumeHook(null, {
  provider: "cursor",
  transcriptRoot: cursorChatRoot,
  fallbackCwd: "/must/not/win",
  payload: {
    hook_event_name: "sessionStart",
    conversation_id: CURSOR_ID,
    transcript_path: cursorStore,
    cwd,
    source: "startup",
  },
});
check(
  "Cursor hook binds the conversation UUID to its trusted store.db",
  cursorCaptured?.provider === "cursor" &&
    cursorCaptured?.sessionId === CURSOR_ID &&
    cursorCaptured?.transcriptPath === fsSync.realpathSync(cursorStore) &&
    cursorCaptured?.cwd === cwd &&
    cursorCaptured?.foregroundActive === true &&
    cursorCaptured?.model == null &&
    cursorCaptured?.effort == null,
  JSON.stringify(cursorCaptured),
);

const cursorLaunch = buildAgentResumeLaunch(cursorCaptured, {
  transcriptRoot: cursorChatRoot,
});
check(
  "Cursor resume does not require model or effort",
  cursorLaunch.ok === true &&
    cursorLaunch.argv[0] === "agent" &&
    hasPair(cursorLaunch.argv, "--resume", CURSOR_ID) &&
    hasPair(cursorLaunch.argv, "--workspace", cwd) &&
    cursorLaunch.argv.includes("--trust") &&
    !cursorLaunch.argv.includes("--model"),
  JSON.stringify(cursorLaunch),
);
check(
  "Cursor resume of an unverified permission keeps --trust without --force by default (assumed-ask)",
  cursorLaunch.argv.at(-1) === "--trust" &&
    !cursorLaunch.argv.includes("--force") &&
    cursorLaunch.assumedPermission === false &&
    cursorLaunch.assumedMode === "ask" &&
    cursorLaunch.spec.settingsSource === "assumed-ask",
  JSON.stringify(cursorLaunch),
);
const cursorYolo = buildAgentResumeLaunch(cursorCaptured, {
  transcriptRoot: cursorChatRoot,
  assumeYolo: true,
});
check(
  "with assumeYolo, Cursor resume marks unverified permission as the authorized yolo assumption (--force --trust)",
  cursorYolo.ok === true &&
    JSON.stringify(cursorYolo.argv.slice(-2)) === JSON.stringify(["--force", "--trust"]) &&
    JSON.stringify(cursorYolo.argv.filter((argument) => argument !== "--force")) ===
      JSON.stringify(cursorLaunch.argv) &&
    cursorYolo.assumedPermission === true &&
    cursorYolo.spec.settingsSource === "assumed-yolo",
  JSON.stringify(cursorYolo),
);

const cursorWithModel = buildAgentResumeLaunch(
  {
    ...cursorCaptured,
    model: "grok-4.6",
    effort: "xhigh",
  },
  { transcriptRoot: cursorChatRoot },
);
check(
  "Cursor optional model/effort become a parameterized --model token",
  cursorWithModel.ok === true &&
    hasPair(cursorWithModel.argv, "--model", "grok-4.6[effort=xhigh]"),
  JSON.stringify(cursorWithModel.argv),
);

// Phase 0 increment 0.11: a RECORDED permission mode replays exactly whether
// or not the owner's assumeYolo is set: the same argv, no assumed label.
{
  const both = (spec, options = {}) => [
    buildAgentResumeLaunch(spec, options),
    buildAgentResumeLaunch(spec, { ...options, assumeYolo: true }),
  ];
  const unchanged = ([ask, yolo], tail) =>
    ask.ok === true && yolo.ok === true &&
    JSON.stringify(ask.argv) === JSON.stringify(yolo.argv) &&
    JSON.stringify(ask.argv.slice(-tail.length)) === JSON.stringify(tail) &&
    [ask, yolo].every((launch) =>
      launch.assumedMode === null && launch.assumedPermission === false &&
      !String(launch.spec.settingsSource).startsWith("assumed-"));
  for (const [mode, tail] of [
    ["default", ["--permission-mode", "manual"]],
    ["manual", ["--permission-mode", "manual"]],
    ["acceptEdits", ["--permission-mode", "acceptEdits"]],
    ["auto", ["--permission-mode", "auto"]],
    ["dontAsk", ["--permission-mode", "dontAsk"]],
    ["plan", ["--permission-mode", "plan"]],
    ["bypassPermissions", ["--dangerously-skip-permissions"]],
  ]) {
    const pair = both(normalizeAgentResume({ ...assumedClaude, permissionMode: mode }));
    check(`known Claude mode ${mode} replays exactly with and without assumeYolo`,
      unchanged(pair, tail), JSON.stringify(pair.map((launch) => launch.argv)));
  }
  for (const mode of ["force", "yolo", "bypassPermissions"]) {
    const pair = both({ ...cursorCaptured, permissionMode: mode }, { transcriptRoot: cursorChatRoot });
    check(`known Cursor force mode ${mode} keeps --force --trust with and without assumeYolo`,
      unchanged(pair, ["--force", "--trust"]), JSON.stringify(pair.map((launch) => launch.argv)));
  }
  const codexRows = [
    ["yolo (disabled profile, never)", { approvalMode: "never", sandboxPolicy: { type: "disabled" } },
      ["--dangerously-bypass-approvals-and-sandbox"]],
    ["yolo (never, danger-full-access)", { approvalMode: "never", sandboxPolicy: { type: "danger-full-access" } },
      ["--dangerously-bypass-approvals-and-sandbox"]],
  ];
  for (const approval of ["on-request", "never"]) {
    for (const sandbox of ["read-only", "workspace-write"]) {
      codexRows.push([`${approval} + ${sandbox}`, { approvalMode: approval, sandboxPolicy: { type: sandbox } },
        ["--ask-for-approval", approval, "--sandbox", sandbox]]);
    }
  }
  codexRows.push(["on-request + danger-full-access", { approvalMode: "on-request", sandboxPolicy: { type: "danger-full-access" } },
    ["--ask-for-approval", "on-request", "--sandbox", "danger-full-access"]]);
  for (const [label, row, flags] of codexRows) {
    const pair = both(codexCaptured, { transcriptRoot: codexRoot, codexThreadState: codexThreadState(row) });
    check(`known Codex permission ${label} replays exactly with and without assumeYolo`,
      unchanged(pair, [...flags, CODEX_ID]), JSON.stringify(pair.map((launch) => launch.argv)));
  }
  const codexBypassMode = both(
    normalizeAgentResume({ ...codexCaptured, permissionMode: "bypassPermissions" }),
    { transcriptRoot: codexRoot, codexThreadState: codexThreadState({ approvalMode: null, sandboxPolicy: {} }) },
  );
  check("a Codex session recorded as bypassPermissions (no approval/sandbox detail) replays yolo with and without assumeYolo",
    unchanged(codexBypassMode, ["--dangerously-bypass-approvals-and-sandbox", CODEX_ID]),
    JSON.stringify(codexBypassMode.map((launch) => launch.argv)));
}

// Phase 0 increment 0.11: server.js hands the owner's flag to every resume
// path, a SOURCE check (as probe-requests-reap-orphans does for the requests
// plugin's setupRequests call): the Reviews [Resume] build and the recovery
// and Fork factories, and the cswap migration through the core.resumeAssumeYolo
// service the cswap-accounts plugin reads (3.18). A dropped flag quietly resumes the
// owner's unrecorded modes in ask mode; a literal `true` resumes a stranger's
// in bypass mode.
// probe-agent-resume runs the recovery path end to end in both directions.
{
  const serverSource = fsSync
    .readFileSync(new URL("../server.js", import.meta.url), "utf8")
    .replace(/\/\/[^\n]*/g, "");
  // The balanced `name(...)` text of every call to `name`.
  const callTexts = (name, source = serverSource) => {
    const texts = [];
    for (let at = source.indexOf(`${name}(`); at >= 0; at = source.indexOf(`${name}(`, at + 1)) {
      let depth = 0;
      for (let i = at + name.length; i < source.length; i += 1) {
        if (source[i] === "(") depth += 1;
        else if (source[i] === ")" && --depth === 0) {
          texts.push(source.slice(at, i + 1));
          break;
        }
      }
    }
    return texts;
  };
  const flat = (texts) => texts.map((text) => text.replace(/\s+/g, " ").slice(0, 300)).join(" | ") || "no call";
  check(
    "server.js imports AGENT_RESUME_ASSUME_YOLO from config.js",
    /import\s*\{[^}]*\bAGENT_RESUME_ASSUME_YOLO\b[^}]*\}\s*from\s*"\.\/config\.js"/.test(serverSource),
  );
  const builds = callTexts("buildAgentResumeLaunch");
  check(
    "server.js: every buildAgentResumeLaunch call (the Reviews [Resume]) passes assumeYolo: AGENT_RESUME_ASSUME_YOLO",
    builds.length > 0 && builds.every((text) => /\bassumeYolo:\s*AGENT_RESUME_ASSUME_YOLO\s*[,}]/.test(text)),
    flat(builds),
  );
  check("server.js seeds the plugins' core.resumeAssumeYolo service with AGENT_RESUME_ASSUME_YOLO",
    /"core\.resumeAssumeYolo":\s*AGENT_RESUME_ASSUME_YOLO\s*[,}]/.test(serverSource));
  // The cswap-accounts plugin (absent from a published tree).
  const cswapIndex = new URL("../plugins/cswap-accounts/server/index.js", import.meta.url);
  if (fsSync.existsSync(cswapIndex)) {
    const calls = callTexts("createClaudeSessionService", fsSync.readFileSync(cswapIndex, "utf8").replace(/\/\/[^\n]*/g, ""));
    check("the cswap-accounts plugin: createClaudeSessionService gets resumeAssumeYolo from core.resumeAssumeYolo, strictly true",
      calls.length === 1 && /\bresumeAssumeYolo:\s*ctx\.services\.get\("core\.resumeAssumeYolo"\)\s*===\s*true\s*[,}]/.test(calls[0]),
      flat(calls));
  }
  for (const factory of ["createAgentRecovery", "createAgentFork"]) {
    const calls = callTexts(factory);
    check(
      `server.js: ${factory} gets resumeAssumeYolo: AGENT_RESUME_ASSUME_YOLO`,
      calls.length === 1 && /\bresumeAssumeYolo:\s*AGENT_RESUME_ASSUME_YOLO\s*[,}]/.test(calls[0]),
      flat(calls),
    );
  }
}

const cursorFound = captureAgentResumeHook(null, {
  provider: "cursor",
  transcriptRoot: cursorChatRoot,
  payload: {
    session_id: CURSOR_ID,
    cwd,
  },
});
check(
  "Cursor SessionStart can resolve store.db from the conversation UUID alone",
  cursorFound?.transcriptPath === fsSync.realpathSync(cursorStore),
  JSON.stringify(cursorFound),
);

const cursorEffortFromParams = captureAgentResumeHook(cursorCaptured, {
  provider: "cursor",
  transcriptRoot: cursorChatRoot,
  payload: {
    conversation_id: CURSOR_ID,
    model: "grok-4.6",
    model_params: { effort: "xhigh" },
  },
});
check(
  "Cursor sessionStart model_params.effort is captured for optional --model",
  cursorEffortFromParams?.model === "grok-4.6" &&
    cursorEffortFromParams?.effort === "xhigh",
  JSON.stringify(cursorEffortFromParams),
);

check(
  "Cursor first capture without a trusted identity file is ignored",
  captureAgentResumeHook(null, {
    provider: "cursor",
    transcriptRoot: cursorChatRoot,
    payload: {
      session_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      cwd,
    },
  }) === null,
);
check(
  "a Cursor store outside the configured chat root is rejected",
  captureAgentResumeHook(null, {
    provider: "cursor",
    transcriptRoot: cursorChatRoot,
    payload: {
      session_id: CURSOR_ID,
      transcript_path: path.join(TMP, CURSOR_ID, "store.db"),
      cwd,
    },
  }) === null,
);
check(
  "Cursor resume is blocked without a session id",
  buildAgentResumeLaunch({
    ...cursorCaptured,
    sessionId: null,
  }).errorCode === "missing-session-id",
);

// A symlink lexically beneath the provider root must not escape that root.
const escapeId = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
const outsideDir = path.join(TMP, "outside");
fsSync.mkdirSync(outsideDir);
const outsideTranscript = path.join(outsideDir, `${escapeId}.jsonl`);
writeJsonl(outsideTranscript, [
  {
    type: "assistant",
    effort: "max",
    message: { model: "claude-opus-4-8" },
  },
]);
const escapedLink = path.join(claudeRoot, `${escapeId}.jsonl`);
fsSync.symlinkSync(outsideTranscript, escapedLink);
check(
  "provider-root trust rejects an in-root symlink escaping to another tree",
  captureAgentResumeHook(null, {
    provider: "claude",
    transcriptRoot: claudeRoot,
    payload: {
      session_id: escapeId,
      transcript_path: escapedLink,
      cwd,
      model: "claude-opus-4-8",
      permission_mode: "bypassPermissions",
    },
  }) === null,
);

// ---------------------------------------------------------------------------
// Shell quoting: execute a round-trip through /bin/sh and prove metacharacters
// remain literal arguments rather than commands.
// ---------------------------------------------------------------------------
const injectionSentinel = path.join(TMP, "INJECTION-RAN");
const maliciousArgs = [
  `quote'; touch '${injectionSentinel}'; #`,
  `$(touch '${injectionSentinel}')`,
  `semi;touch '${injectionSentinel}'`,
  "spaces and * glob",
];
const argvEcho = [
  process.execPath,
  "-e",
  "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
  ...maliciousArgs,
];
const roundTrip = spawnSync("/bin/sh", ["-c", shellJoinAgentArgv(argvEcho)], {
  encoding: "utf8",
});
let echoedArgs = null;
try {
  echoedArgs = JSON.parse(roundTrip.stdout);
} catch {
  /* assertion below reports stderr */
}
check(
  "shellJoinAgentArgv round-trips quotes, substitutions, semicolons, spaces, and globs",
  roundTrip.status === 0 &&
    JSON.stringify(echoedArgs) === JSON.stringify(maliciousArgs),
  `${roundTrip.stderr} ${roundTrip.stdout}`,
);
check(
  "malicious shell-looking values execute no injected command",
  !fsSync.existsSync(injectionSentinel),
);

const maliciousSpec = normalizeAgentResume({
  ...codexCaptured,
  cwd: path.join(TMP, `cwd'; touch '${injectionSentinel}'; #`),
  workspaceRoots: [
    path.join(TMP, `root$(touch '${injectionSentinel}')`),
  ],
});
const maliciousLaunch = buildAgentResumeLaunch(maliciousSpec, {
  transcriptRoot: codexRoot,
  codexThreadState: codexThreadState({
    threadCwd: maliciousSpec.cwd,
  }),
});
spawnSync("/bin/sh", ["-c", maliciousLaunch.command], {
  encoding: "utf8",
  // Keep the real Codex binary out of this adversarial execution. A quoting
  // failure would still run `touch` as a shell command.
  env: { PATH: "/usr/bin:/bin" },
});
check(
  "a reconstructed resume command shell-quotes malicious cwd/root values",
  !fsSync.existsSync(injectionSentinel),
  maliciousLaunch.command,
);

// The reader's public maxBytes input must not turn an explicitly bounded API
// into an unbounded full-file parse (Infinity/huge caller input).
const hugePath = path.join(TMP, "huge.jsonl");
{
  const fd = fsSync.openSync(hugePath, "w");
  try {
    fsSync.writeSync(fd, '{"type":"outside-bounded-tail","pad":"');
    fsSync.writeSync(fd, Buffer.alloc(33 * 1024 * 1024, "a"));
    fsSync.writeSync(fd, '"}\n{"type":"inside-bounded-tail"}\n');
  } finally {
    fsSync.closeSync(fd);
  }
}
const bounded = readJsonlTail(hugePath, Number.POSITIVE_INFINITY);
check(
  "readJsonlTail hard-caps even an infinite caller-provided byte bound",
  bounded.some((record) => record.type === "inside-bounded-tail") &&
    !bounded.some((record) => record.type === "outside-bounded-tail"),
  bounded.map((record) => record.type).join(","),
);

const fencedPath = path.join(TMP, "fenced.jsonl");
fsSync.writeFileSync(fencedPath, `${JSON.stringify({ type: "before-stop" })}\n`);
const stopOffset = fsSync.statSync(fencedPath).size;
fsSync.appendFileSync(fencedPath, `${JSON.stringify({ type: "after-stop" })}\n`);
const fenced = readJsonlTailThrough(fencedPath, stopOffset);
const fencedSnapshot = readJsonlTailThroughSnapshot(fencedPath, stopOffset);
check(
  "readJsonlTailThrough excludes records appended after the captured boundary",
  fenced.some((record) => record.type === "before-stop") &&
    !fenced.some((record) => record.type === "after-stop") &&
    fencedSnapshot?.truncatedPrefix === false &&
    fencedSnapshot?.startOffset === 0 &&
    fencedSnapshot?.endOffset === stopOffset,
  JSON.stringify({ fenced, fencedSnapshot }),
);
check(
  "readJsonlTailThroughSnapshot rejects a fence beyond EOF",
  readJsonlTailThroughSnapshot(fencedPath, fsSync.statSync(fencedPath).size + 1) ===
    null,
);
const partialPath = path.join(TMP, "partial-fence.jsonl");
fsSync.writeFileSync(
  partialPath,
  `${JSON.stringify({ type: "complete" })}\n{"type":"partial`,
);
const partialSnapshot = readJsonlTailThroughSnapshot(
  partialPath,
  fsSync.statSync(partialPath).size,
);
check(
  "readJsonlTailThroughSnapshot exposes an incomplete final record",
  partialSnapshot?.truncatedRecord === true &&
    partialSnapshot.completeBytes < partialSnapshot.endOffset &&
    partialSnapshot.malformedRecordCount === 1,
  JSON.stringify(partialSnapshot),
);
const malformedPath = path.join(TMP, "malformed-fence.jsonl");
fsSync.writeFileSync(malformedPath, `${JSON.stringify({ type: "ok" })}\n{bad}\n`);
const malformedSnapshot = readJsonlTailThroughSnapshot(
  malformedPath,
  fsSync.statSync(malformedPath).size,
);
check(
  "readJsonlTailThroughSnapshot counts malformed complete records",
  malformedSnapshot?.truncatedRecord === false &&
    malformedSnapshot.completeBytes === malformedSnapshot.endOffset &&
    malformedSnapshot.malformedRecordCount === 1,
  JSON.stringify(malformedSnapshot),
);
const truncatedSnapshot = readJsonlTailThroughSnapshot(
  hugePath,
  fsSync.statSync(hugePath).size,
  4096,
);
check(
  "readJsonlTailThroughSnapshot reports a truncated prefix",
  truncatedSnapshot?.truncatedPrefix === true &&
    truncatedSnapshot.startOffset > 0,
  JSON.stringify(truncatedSnapshot),
);

const publicSummary = publicAgentResume(codexCaptured);
check(
  "public resume summary exposes useful state but no transcript path or argv",
  publicSummary?.provider === "codex" &&
    publicSummary?.sessionId === CODEX_ID &&
    publicSummary?.model === "gpt-5.6-sol" &&
    !Object.hasOwn(publicSummary, "transcriptPath") &&
    !Object.hasOwn(publicSummary, "argv") &&
    !Object.hasOwn(publicSummary, "command"),
  JSON.stringify(publicSummary),
);

// ---------------------------------------------------------------------------
// Fork (agent-fork.js): the same pure build with {fork}. The exact argv per
// provider, the non-fork output unchanged, the fork-only refusals, every
// inherited block, and a trailing partial line read up to its last complete
// line for a fork only.
// ---------------------------------------------------------------------------
const FORK_CLAUDE_SRC = "f0f0f0f0-1111-4222-8333-444455556666";
const FORK_CLAUDE_NEW = "f1f1f1f1-7777-4888-9999-aaaabbbbcccc";
const forkClaudePath = path.join(claudeRoot, "fork-project", `${FORK_CLAUDE_SRC}.jsonl`);
fsSync.mkdirSync(path.dirname(forkClaudePath), { recursive: true });
const forkClaudeLines = [
  { type: "permission-mode", permissionMode: "acceptEdits", sessionId: FORK_CLAUDE_SRC },
  { type: "user", sessionId: FORK_CLAUDE_SRC, message: { content: "Summarize the weekly report." } },
  { type: "assistant", sessionId: FORK_CLAUDE_SRC, effort: "high", message: { model: "claude-opus-4-8" } },
].map((record) => JSON.stringify(record));
fsSync.writeFileSync(forkClaudePath, `${forkClaudeLines.join("\n")}\n`);
const forkClaudeStop = (transcriptPath = forkClaudePath) => captureAgentResumeHook(null, {
  provider: "claude",
  transcriptRoot: claudeRoot,
  payload: {
    hook_event_name: "Stop",
    session_id: FORK_CLAUDE_SRC,
    transcript_path: transcriptPath,
    cwd,
    effort: { level: "high" },
    permission_mode: "acceptEdits",
  },
});
const forkClaudeSpec = normalizeAgentResume({ ...forkClaudeStop(), workspaceRoots: [cwd, addDir] });
const launchShape = (launch) => JSON.stringify({
  ok: launch.ok, errorCode: launch.errorCode, argv: launch.argv, command: launch.command,
  cwd: launch.cwd, assumedPermission: launch.assumedPermission, keys: Object.keys(launch).sort(),
});
const claudePlain = buildAgentResumeLaunch(forkClaudeSpec, { transcriptRoot: claudeRoot });
const claudeNullFork = buildAgentResumeLaunch(forkClaudeSpec, { transcriptRoot: claudeRoot, fork: null });
const claudeForked = buildAgentResumeLaunch(forkClaudeSpec, {
  transcriptRoot: claudeRoot,
  fork: { sessionId: FORK_CLAUDE_NEW },
});
check(
  "fork: no fork option builds exactly the plain resume (no new key)",
  claudePlain.ok === true && launchShape(claudePlain) === launchShape(claudeNullFork) &&
    !Object.hasOwn(claudePlain, "forkSessionId") &&
    JSON.stringify(claudePlain.argv) === JSON.stringify([
      "claude", "--resume", FORK_CLAUDE_SRC, "--model", "claude-opus-4-8", "--effort", "high",
      "--add-dir", addDir, "--permission-mode", "acceptEdits",
    ]),
  launchShape(claudePlain),
);
check(
  "fork: Claude argv is the resume argv with --fork-session --session-id NEW right after SRC",
  claudeForked.ok === true &&
    JSON.stringify(claudeForked.argv) === JSON.stringify([
      "claude", "--resume", FORK_CLAUDE_SRC, "--fork-session", "--session-id", FORK_CLAUDE_NEW,
      "--model", "claude-opus-4-8", "--effort", "high", "--add-dir", addDir,
      "--permission-mode", "acceptEdits",
    ]) &&
    claudeForked.forkSessionId === FORK_CLAUDE_NEW &&
    claudeForked.command === shellJoinAgentArgv(claudeForked.argv) &&
    claudeForked.assumedPermission === false &&
    !claudeForked.argv.includes("-n") && !claudeForked.argv.includes("--name"),
  JSON.stringify(claudeForked),
);
check(
  "fork: the returned spec is the SOURCE's (same id), never the fork's",
  claudeForked.spec?.sessionId === FORK_CLAUDE_SRC && claudeForked.cwd === cwd,
  JSON.stringify(claudeForked.spec),
);
const claudeBypassForked = buildAgentResumeLaunch(
  { ...forkClaudeSpec, permissionMode: "bypassPermissions" },
  { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } },
);
check(
  "fork: a bypass source forks with --dangerously-skip-permissions",
  claudeBypassForked.ok === true &&
    claudeBypassForked.argv.at(-1) === "--dangerously-skip-permissions" &&
    claudeBypassForked.argv.indexOf("--fork-session") === 3,
  JSON.stringify(claudeBypassForked.argv),
);
for (const [label, sessionId] of [
  ["NEW === SRC (Claude would append to SRC's transcript)", FORK_CLAUDE_SRC],
  ["an uppercase NEW (Claude keeps it verbatim)", FORK_CLAUDE_NEW.toUpperCase()],
  ["a non-UUID NEW", "not-a-uuid"],
  ["no NEW at all", undefined],
]) {
  const refused = buildAgentResumeLaunch(forkClaudeSpec, { transcriptRoot: claudeRoot, fork: { sessionId } });
  check(`fork: ${label} -> fork-invalid-id`, refused.ok === false && refused.errorCode === "fork-invalid-id" &&
    refused.argv === null, JSON.stringify({ errorCode: refused.errorCode }));
}
const inheritedInactive = buildAgentResumeLaunch(
  { ...forkClaudeSpec, foregroundActive: false },
  { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } },
);
const inheritedNoId = buildAgentResumeLaunch(
  { ...forkClaudeSpec, sessionId: null },
  { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } },
);
const noAssistantPath = path.join(claudeRoot, "fork-project", "f2f2f2f2-1111-4222-8333-444455556666.jsonl");
fsSync.writeFileSync(noAssistantPath, `${forkClaudeLines[0]}\n${forkClaudeLines[1]}\n`);
const inheritedNoModel = buildAgentResumeLaunch(
  captureAgentResumeHook(null, {
    provider: "claude", transcriptRoot: claudeRoot,
    payload: { hook_event_name: "SessionStart", session_id: "f2f2f2f2-1111-4222-8333-444455556666", transcript_path: noAssistantPath, cwd, source: "startup" },
  }),
  { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } },
);
check(
  "fork: every existing block still applies (inactive, missing-session-id, missing-model)",
  inheritedInactive.errorCode === "inactive" && inheritedNoId.errorCode === "missing-session-id" &&
    inheritedNoModel.errorCode === "missing-model",
  JSON.stringify([inheritedInactive.errorCode, inheritedNoId.errorCode, inheritedNoModel.errorCode]),
);

// A mid-turn source: an unterminated last line the CLI is still writing.
const FORK_PARTIAL_SRC = "f3f3f3f3-1111-4222-8333-444455556666";
const forkPartialPath = path.join(claudeRoot, "fork-project", `${FORK_PARTIAL_SRC}.jsonl`);
fsSync.writeFileSync(forkPartialPath, `${forkClaudeLines.join("\n").replaceAll(FORK_CLAUDE_SRC, FORK_PARTIAL_SRC)}\n`);
const partialBound = normalizeAgentResume({
  ...captureAgentResumeHook(null, {
    provider: "claude", transcriptRoot: claudeRoot,
    payload: { hook_event_name: "Stop", session_id: FORK_PARTIAL_SRC, transcript_path: forkPartialPath, cwd, effort: { level: "high" }, permission_mode: "acceptEdits" },
  }),
});
fsSync.appendFileSync(forkPartialPath, '{"type":"assistant","sessionId":"f3f3f3f3-1111-4222-8333-444455556666","message":{"model":"claude-');
const partialPlain = buildAgentResumeLaunch(partialBound, { transcriptRoot: claudeRoot });
const partialForked = buildAgentResumeLaunch(partialBound, { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } });
check(
  "partial last line: a resume still fails closed (missing-model), unchanged",
  partialPlain.ok === false && partialPlain.errorCode === "missing-model",
  JSON.stringify({ errorCode: partialPlain.errorCode }),
);
check(
  "partial last line: a fork reads up to the last complete line and builds",
  partialForked.ok === true && hasPair(partialForked.argv, "--model", "claude-opus-4-8") &&
    hasPair(partialForked.argv, "--effort", "high"),
  JSON.stringify(partialForked),
);
// Captured while the fragment was already there: the durable spec lost its
// model; only the fork's full tolerant re-read recovers it.
const partialAtCapture = captureAgentResumeHook(null, {
  provider: "claude", transcriptRoot: claudeRoot,
  payload: { hook_event_name: "Stop", session_id: FORK_PARTIAL_SRC, transcript_path: forkPartialPath, cwd, effort: { level: "high" }, permission_mode: "acceptEdits" },
});
const strandedPlain = buildAgentResumeLaunch(partialAtCapture, { transcriptRoot: claudeRoot });
const strandedForked = buildAgentResumeLaunch(partialAtCapture, { transcriptRoot: claudeRoot, fork: { sessionId: FORK_CLAUDE_NEW } });
check(
  "partial line at capture: resume blocks, fork re-reads the tail to its last complete line",
  partialAtCapture?.model === null && strandedPlain.errorCode === "missing-model" &&
    strandedForked.ok === true && hasPair(strandedForked.argv, "--model", "claude-opus-4-8"),
  JSON.stringify({ captured: partialAtCapture?.model, plain: strandedPlain.errorCode, fork: strandedForked.errorCode }),
);

// Codex: `fork` in place of `resume`, every -c still at the root, --no-daemon,
// SRC last and no prompt; Codex mints the fork's id itself.
const FORK_CODEX_SRC = "01a1aaaa-0000-7000-8000-00000000c0de";
const forkCodexPath = path.join(codexRoot, `rollout-2026-10-27T09-00-00-${FORK_CODEX_SRC}.jsonl`);
fsSync.writeFileSync(forkCodexPath, `${[
  { type: "session_meta", payload: { id: FORK_CODEX_SRC, session_id: FORK_CODEX_SRC, cwd, model_provider: "openai", source: "cli" } },
  { type: "turn_context", payload: { cwd, workspace_roots: [cwd], model: "gpt-6-astra", model_provider: "openai", effort: "low", approval_policy: "never", sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" } } },
].map((record) => JSON.stringify(record)).join("\n")}\n`);
const forkCodexState = (overrides = {}) => codexThreadState({
  sessionId: FORK_CODEX_SRC, transcriptPath: forkCodexPath, model: "gpt-6-astra", effort: "low", ...overrides,
});
const forkCodexSpec = captureAgentResumeHook(null, {
  provider: "codex", transcriptRoot: codexRoot, codexThreadState: forkCodexState(),
  payload: { hook_event_name: "Stop", session_id: FORK_CODEX_SRC, transcript_path: forkCodexPath, cwd },
});
const codexPlain = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, codexThreadState: forkCodexState() });
const codexForked = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, codexThreadState: forkCodexState(), fork: {} });
check(
  "fork: Codex argv is exact (root -c, `fork`, --no-daemon, SRC last, no prompt)",
  codexForked.ok === true &&
    JSON.stringify(codexForked.argv) === JSON.stringify([
      "codex", "-c", 'model_reasoning_effort="low"', "-c", 'model_provider="openai"',
      "fork", "--model", "gpt-6-astra", "-C", cwd,
      "--dangerously-bypass-approvals-and-sandbox", "--no-daemon", FORK_CODEX_SRC,
    ]) &&
    codexForked.forkSessionId === null && codexForked.assumedPermission === false,
  JSON.stringify(codexForked),
);
check(
  "fork: the Codex resume argv is unchanged (`resume`, no --no-daemon)",
  codexPlain.ok === true && !Object.hasOwn(codexPlain, "forkSessionId") &&
    JSON.stringify(codexPlain.argv) === JSON.stringify(
      codexForked.argv.map((arg) => (arg === "fork" ? "resume" : arg)).filter((arg) => arg !== "--no-daemon"),
    ),
  JSON.stringify(codexPlain.argv),
);
const codexAskForked = buildAgentResumeLaunch(forkCodexSpec, {
  transcriptRoot: codexRoot,
  codexThreadState: forkCodexState({ approvalMode: "on-request", sandboxPolicy: { type: "workspace-write" } }),
  fork: {},
});
check(
  "fork: a Codex approval+sandbox pair rides after `fork`, before --no-daemon SRC",
  codexAskForked.ok === true &&
    hasPair(codexAskForked.argv, "--ask-for-approval", "on-request") &&
    hasPair(codexAskForked.argv, "--sandbox", "workspace-write") &&
    codexAskForked.argv.slice(-2).join(" ") === `--no-daemon ${FORK_CODEX_SRC}` &&
    codexAskForked.argv.lastIndexOf("-c") < codexAskForked.argv.indexOf("fork"),
  JSON.stringify(codexAskForked.argv),
);
const untrustedState = forkCodexState({ approvalMode: "untrusted", sandboxPolicy: { type: "workspace-write" } });
const codexUntrustedForked = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, codexThreadState: untrustedState, fork: {} });
const codexUntrustedPlain = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, codexThreadState: untrustedState });
const codexUntrustedYolo = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, codexThreadState: untrustedState, assumeYolo: true });
// Codex 0.164 rejects `-a untrusted` and exits; no fallback loosens it.
check(
  "a Codex 'untrusted' approval policy -> unsupported-approval for fork AND resume, assumeYolo or not",
  [codexUntrustedForked, codexUntrustedPlain, codexUntrustedYolo].every(
    (launch) => launch.ok === false && launch.errorCode === "unsupported-approval" && launch.argv === null,
  ),
  JSON.stringify([codexUntrustedForked, codexUntrustedPlain, codexUntrustedYolo].map((launch) => launch.errorCode)),
);
const codexNoStateForked = buildAgentResumeLaunch(forkCodexSpec, { transcriptRoot: codexRoot, fork: {} });
check(
  "fork: the Codex thread-row proof still applies (codex-state-unavailable)",
  codexNoStateForked.ok === false && codexNoStateForked.errorCode === "codex-state-unavailable",
  JSON.stringify({ errorCode: codexNoStateForked.errorCode }),
);
// A Codex settings record still being written at capture.
const FORK_CODEX_PARTIAL = "01a1aaaa-0000-7000-8000-0000000fa17e";
const forkCodexPartialPath = path.join(codexRoot, `rollout-2026-10-27T09-05-00-${FORK_CODEX_PARTIAL}.jsonl`);
fsSync.writeFileSync(forkCodexPartialPath, `${fsSync.readFileSync(forkCodexPath, "utf8").replaceAll(FORK_CODEX_SRC, FORK_CODEX_PARTIAL)}{"type":"turn_context","payload":{"model":"gpt-6`);
const partialCodexState = forkCodexState({ sessionId: FORK_CODEX_PARTIAL, transcriptPath: forkCodexPartialPath });
const partialCodexSpec = captureAgentResumeHook(null, {
  provider: "codex", transcriptRoot: codexRoot, codexThreadState: partialCodexState,
  payload: { hook_event_name: "Stop", session_id: FORK_CODEX_PARTIAL, transcript_path: forkCodexPartialPath, cwd },
});
const partialCodexPlain = buildAgentResumeLaunch(partialCodexSpec, { transcriptRoot: codexRoot, codexThreadState: partialCodexState });
const partialCodexForked = buildAgentResumeLaunch(partialCodexSpec, { transcriptRoot: codexRoot, codexThreadState: partialCodexState, fork: {} });
check(
  "partial Codex line: resume blocks (settings unknown), fork builds from the complete records",
  partialCodexSpec?.codexTranscriptSettingsUnknown === true &&
    partialCodexPlain.errorCode === "codex-transcript-settings-unknown" &&
    partialCodexForked.ok === true && hasPair(partialCodexForked.argv, "--model", "gpt-6-astra") &&
    partialCodexForked.argv.at(-1) === FORK_CODEX_PARTIAL,
  JSON.stringify({ plain: partialCodexPlain.errorCode, fork: partialCodexForked.errorCode, argv: partialCodexForked.argv }),
);
const cursorForked = buildAgentResumeLaunch(cursorCaptured, { transcriptRoot: cursorChatRoot, fork: {} });
check(
  "fork: Cursor has no CLI fork -> fork-unsupported",
  cursorForked.ok === false && cursorForked.errorCode === "fork-unsupported" && cursorForked.argv === null,
  JSON.stringify({ errorCode: cursorForked.errorCode }),
);

// ---------------------------------------------------------------------------
// Codex 0.162+: workspace roots ride only on the rollout's own session_meta and
// on thread_settings_applied (`runtime_workspace_roots`); turn_context carries
// none, so a resume or fork used to drop every --add-dir.
// ---------------------------------------------------------------------------
const ROOTS_ID = "01a1bbbb-0000-7000-8000-0000000a11d1";
const ROOTS_PARENT = "01a1bbbb-0000-7000-8000-00000000fa7e";
const rootsPath = path.join(codexRoot, `rollout-2026-10-28T09-00-00-${ROOTS_ID}.jsonl`);
const otherCwd = path.join(TMP, "another-tree");
fsSync.mkdirSync(otherCwd, { recursive: true });
const rootsMeta = (roots, overrides = {}) => ({
  type: "session_meta",
  payload: { id: ROOTS_ID, session_id: ROOTS_ID, cwd, runtime_workspace_roots: roots, model_provider: "openai", source: "cli", cli_version: "0.164.0", ...overrides },
});
const rootsApplied = (roots, overrides = {}) => ({
  type: "event_msg",
  payload: {
    type: "thread_settings_applied",
    thread_settings: {
      cwd, model: "gpt-6-astra", model_provider_id: "openai", reasoning_effort: "low", approval_policy: "never",
      permission_profile: { type: "disabled" }, ...(roots ? { runtime_workspace_roots: roots } : {}), ...overrides,
    },
  },
});
const rootsContext = (overrides = {}) => ({
  type: "turn_context",
  payload: {
    cwd, model: "gpt-6-astra", effort: "low", approval_policy: "never",
    sandbox_policy: { type: "danger-full-access" }, permission_profile: { type: "disabled" }, ...overrides,
  },
});
const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
// Each check asserts on, and prints, one record list's extracted roots.
const rootsCheck = (name, records, expected) => {
  const roots = extractCodexResumeSettings(records).workspaceRoots;
  check(name, same(roots, expected), JSON.stringify(roots));
};

rootsCheck(
  "0.164 rollout: session_meta + thread_settings_applied roots survive a list-less turn_context",
  [rootsMeta([cwd, addDir]), rootsApplied([cwd, addDir]), rootsApplied([cwd, addDir]), rootsContext()],
  [cwd, addDir],
);
rootsCheck(
  "0.164 rollout: session_meta roots alone reach the turn_context",
  [rootsMeta([cwd, addDir]), rootsContext()],
  [cwd, addDir],
);
rootsCheck(
  "a subagent rollout's repeated parent session_meta never replaces the rollout's own roots",
  [rootsMeta([cwd, addDir]), rootsMeta([cwd], { id: ROOTS_PARENT, session_id: ROOTS_PARENT }), rootsContext()],
  [cwd, addDir],
);
rootsCheck(
  "a newer thread_settings_applied list replaces the older one (a dropped root stays dropped)",
  [rootsMeta([cwd, addDir]), rootsApplied([cwd]), rootsContext()],
  [cwd],
);
const otherCwdSettings = extractCodexResumeSettings([rootsMeta([cwd, addDir]), rootsContext({ cwd: otherCwd })]);
check(
  "a list-less record for another cwd leaves the roots unknown (key absent), never borrowed",
  otherCwdSettings.cwd === otherCwd && !Object.hasOwn(otherCwdSettings, "workspaceRoots"),
  JSON.stringify(otherCwdSettings),
);
rootsCheck(
  "pre-0.162 format unchanged: a list-less settings event keeps its cwd's turn_context roots",
  [rootsContext({ workspace_roots: [cwd, addDir] }), rootsApplied(null)],
  [cwd, addDir],
);
rootsCheck(
  "pre-0.162 format unchanged: a turn_context's own list wins",
  [rootsContext({ workspace_roots: [cwd, addDir] }), rootsContext({ workspace_roots: [cwd] })],
  [cwd],
);

// End to end through the hook capture, the delta re-read and both launch kinds.
fsSync.writeFileSync(rootsPath, [rootsMeta([cwd, addDir]), rootsApplied([cwd, addDir]), rootsApplied([cwd, addDir]), rootsContext()]
  .map((record) => `${JSON.stringify(record)}\n`).join(""));
const appendRollout = (...records) =>
  fsSync.appendFileSync(rootsPath, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
const rootsState = (overrides = {}) => codexThreadState({
  sessionId: ROOTS_ID, transcriptPath: rootsPath, model: "gpt-6-astra", effort: "low", ...overrides,
});
const rootsSpec = captureAgentResumeHook(null, {
  provider: "codex", transcriptRoot: codexRoot, codexThreadState: rootsState(),
  payload: { hook_event_name: "SessionStart", session_id: ROOTS_ID, transcript_path: rootsPath, cwd, source: "startup" },
});
const rootsResume = buildAgentResumeLaunch(rootsSpec, { transcriptRoot: codexRoot, codexThreadState: rootsState() });
const rootsFork = buildAgentResumeLaunch(rootsSpec, { transcriptRoot: codexRoot, codexThreadState: rootsState(), fork: {} });
check(
  "0.164 rollout: the captured spec keeps --add-dir for resume and fork (cwd itself never repeated)",
  same(rootsSpec?.workspaceRoots, [cwd, addDir]) &&
    rootsResume.ok === true && hasPair(rootsResume.argv, "--add-dir", addDir) &&
    rootsFork.ok === true && hasPair(rootsFork.argv, "--add-dir", addDir) &&
    !hasPair(rootsResume.argv, "--add-dir", cwd),
  JSON.stringify({ roots: rootsSpec?.workspaceRoots, resume: rootsResume.argv, fork: rootsFork.argv }),
);
appendRollout(
  { type: "event_msg", payload: { type: "agent_message", message: "done" } },
  rootsContext(),
);
const rootsAfterTurn = buildAgentResumeLaunch(rootsResume.spec, { transcriptRoot: codexRoot, codexThreadState: rootsState() });
check(
  "a later turn (delta read: a list-less turn_context, same cwd) keeps the durable roots",
  rootsAfterTurn.ok === true && hasPair(rootsAfterTurn.argv, "--add-dir", addDir) &&
    same(rootsAfterTurn.spec.workspaceRoots, [cwd, addDir]),
  JSON.stringify({ argv: rootsAfterTurn.argv, roots: rootsAfterTurn.spec?.workspaceRoots }),
);
appendRollout(rootsContext({ cwd: otherCwd }));
const rootsMoved = buildAgentResumeLaunch(rootsAfterTurn.spec, {
  transcriptRoot: codexRoot, codexThreadState: rootsState({ threadCwd: otherCwd }),
});
check(
  "a delta that moves to another cwd with no list clears the old cwd's roots",
  rootsMoved.ok === true && !rootsMoved.argv.includes("--add-dir") && hasPair(rootsMoved.argv, "-C", otherCwd),
  JSON.stringify(rootsMoved.argv),
);
appendRollout(rootsApplied([otherCwd, addDir], { cwd: otherCwd }), rootsContext({ cwd: otherCwd }));
const rootsReapplied = buildAgentResumeLaunch(rootsMoved.spec, {
  transcriptRoot: codexRoot, codexThreadState: rootsState({ threadCwd: otherCwd }),
});
check(
  "a later thread_settings_applied list for the new cwd restores --add-dir",
  rootsReapplied.ok === true && hasPair(rootsReapplied.argv, "--add-dir", addDir) && hasPair(rootsReapplied.argv, "-C", otherCwd),
  JSON.stringify(rootsReapplied.argv),
);

// ---------------------------------------------------------------------------
// The config-default effort (phase 0 increment 0.7c): with no effort configured
// (the wrapper no longer forces one), Codex 0.164 records no `effort` key and an
// explicit `collaboration_mode.settings.reasoning_effort: null`, and its thread
// row's effort is NULL. Resume and fork pass no effort then; anything less
// explicit stays unknown and blocks as before.
// ---------------------------------------------------------------------------
{
  const DEFAULT_ID = "22222222-3333-4444-8555-666666666666";
  const defaultPath = path.join(codexRoot, `rollout-2026-10-28T10-00-00-${DEFAULT_ID}.jsonl`);
  const collaboration = (reasoningEffort) => ({
    mode: "default", settings: { model: "gpt-6-astra", reasoning_effort: reasoningEffort, developer_instructions: null },
  });
  const context = (extra = {}) => ({
    type: "turn_context",
    payload: {
      cwd, model: "gpt-6-astra", approval_policy: "on-request", sandbox_policy: { type: "workspace-write" },
      permission_profile: { type: "managed" }, collaboration_mode: collaboration(null), ...extra,
    },
  });
  const write = (...records) => fsSync.writeFileSync(defaultPath, `${[
    { type: "session_meta", payload: { id: DEFAULT_ID, cwd, model_provider: "openai" } },
    ...records,
  ].map((record) => JSON.stringify(record)).join("\n")}\n`);
  const state = (effort = null) => codexThreadState({
    sessionId: DEFAULT_ID, transcriptPath: defaultPath, model: "gpt-6-astra", effort,
    approvalMode: "on-request", sandboxPolicy: { type: "workspace-write" },
  });
  const spec = () => normalizeAgentResume({
    provider: "codex", sessionId: DEFAULT_ID, transcriptPath: defaultPath, cwd, foregroundActive: true,
  });
  const build = (threadState, fork = null) =>
    buildAgentResumeLaunch(spec(), { transcriptRoot: codexRoot, codexThreadState: threadState, fork });
  const noEffortArg = (launch) => !launch.argv.some((arg) => arg.startsWith("model_reasoning_effort="));

  write(context());
  check("config default: an explicit null collaboration effort with no effort key extracts as the config default",
    extractCodexResumeSettings(readJsonlTail(defaultPath, 1024 * 1024)).effort === CODEX_CONFIG_DEFAULT_EFFORT);
  const resumed = build(state(null));
  const forked = build(state(null), {});
  check("config default: resume passes no effort and keeps model, provider and permissions",
    resumed.ok === true && noEffortArg(resumed) && JSON.stringify(resumed.argv.slice(0, 6)) ===
      JSON.stringify(["codex", "-c", 'model_provider="openai"', "resume", "--model", "gpt-6-astra"]),
    JSON.stringify(resumed));
  check("config default: fork passes no effort either",
    forked.ok === true && noEffortArg(forked) && forked.argv.includes("fork") && forked.argv.includes("--no-daemon"),
    JSON.stringify(forked));
  const picked = build(state("high"));
  check("config default: a thread row effort (a picker change) wins over the transcript's config default",
    picked.ok === true && hasPair(picked.argv, "-c", 'model_reasoning_effort="high"'), JSON.stringify(picked.argv));

  // thread_settings_applied comes LAST here (as in real 0.164 rollouts), so it,
  // not the turn_context before it, decides the effort.
  const applied = (reasoningEffort) => ({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: {
    model: "gpt-6-astra", model_provider_id: "openai", approval_policy: "on-request",
    permission_profile: { type: "managed" }, cwd, collaboration_mode: collaboration(reasoningEffort),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  } } });
  write(context({ effort: "high", collaboration_mode: collaboration("high") }), applied(null));
  check("config default: a trailing thread_settings_applied's explicit null reads the same way",
    extractCodexResumeSettings(readJsonlTail(defaultPath, 1024 * 1024)).effort === CODEX_CONFIG_DEFAULT_EFFORT &&
      build(state(null)).ok === true && noEffortArg(build(state(null))));
  write(context(), applied("high"));
  check("config default: a trailing thread_settings_applied with an effort (a picker change) replaces it",
    extractCodexResumeSettings(readJsonlTail(defaultPath, 1024 * 1024)).effort === "high");

  // The guards: an effort Codex did record but we cannot read never becomes the
  // config default, in the transcript or in the thread row.
  write(context({ effort: "not a level!" }));
  check("config default: an unreadable recorded effort stays unknown (blocked), despite the null collaboration effort",
    extractCodexResumeSettings(readJsonlTail(defaultPath, 1024 * 1024)).effort === null && build(state(null)).ok === false);
  write(context());
  const badRow = build(state("not a level!"));
  check("config default: an unreadable thread row effort blocks instead of following the transcript",
    badRow.ok === false && badRow.errorCode === "missing-effort", JSON.stringify(badRow.errorCode));

  // Fail closed: nothing explicit means unknown, as before 0.7c.
  write(context({ collaboration_mode: undefined }));
  check("config default: no collaboration_mode at all stays unknown (blocked)",
    build(state(null)).ok === false && build(state(null)).errorCode === "codex-transcript-settings-unknown",
    JSON.stringify(build(state(null)).errorCode));
  write(context({ collaboration_mode: { mode: "default", settings: { model: "gpt-6-astra" } } }));
  check("config default: a collaboration settings object without reasoning_effort stays unknown (blocked)",
    build(state(null)).ok === false, JSON.stringify(build(state(null)).errorCode));
  write(context({ effort: "high", collaboration_mode: collaboration("high") }));
  const nullRow = build(state(null));
  check("config default: a NULL thread row under an explicit transcript effort still blocks (missing-effort)",
    nullRow.ok === false && nullRow.errorCode === "missing-effort", JSON.stringify(nullRow.errorCode));
  write(context());
  const blankRow = build({ ...state(null), reasoningEffort: undefined });
  check("config default: a row with no effort column follows the transcript's config default",
    blankRow.ok === true && noEffortArg(blankRow), JSON.stringify(blankRow.errorCode));
  check("config default: a Claude spec never accepts the Codex sentinel",
    buildAgentResumeLaunch(normalizeAgentResume({
      provider: "claude", sessionId: CLAUDE_ID, cwd, model: "opus", effort: CODEX_CONFIG_DEFAULT_EFFORT, foregroundActive: true,
    })).ok === false);
}

fsSync.rmSync(TMP, { recursive: true, force: true });
finish("probe-agent-resume-lib");
