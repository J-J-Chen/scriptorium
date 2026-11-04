// Regression probe: an agent that was in the foreground when its terminal host
// died must resume exactly once, with its durable conversation identity and
// non-negotiable model/effort/permission settings. A server-only restart must
// never relaunch the still-running agent, and a rebooted terminal stays dormant
// until somebody views it. A permission mode that was never recorded resumes
// in ask mode, its notice first, unless the boot carries the owner's flag
// (phase 0 increment 0.11).
//
// Fake executables exercise the real generated zsh wrappers and SessionStart
// endpoint without contacting either provider. The providers' trusted JSONL
// roots supply the exact settings used to reconstruct the resume argv.
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bootProbeServer,
  check,
  connectTerminal,
  finish,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";

const CODEX = {
  provider: "codex",
  sessionId: "11111111-1111-4111-8111-111111111111",
  model: "gpt-5.4",
  effort: "xhigh",
  permission: "yolo",
};
const CLAUDE = {
  provider: "claude",
  sessionId: "22222222-2222-4222-8222-222222222222",
  model: "claude-opus-4-1",
  effort: "high",
  permission: "dangerously-skip-permissions",
};
const EXITED_WHILE_DOWN = {
  provider: "claude",
  sessionId: "33333333-3333-4333-8333-333333333333",
  model: "claude-sonnet-4-6",
  effort: "xhigh",
  permission: "dangerously-skip-permissions",
};
const MISMATCH_TARGET = {
  provider: "codex",
  sessionId: "44444444-4444-4444-8444-444444444444",
  model: "gpt-5.4",
  effort: "high",
  permission: "yolo",
};
const MISMATCH_REPORTED_ID = "55555555-5555-4555-8555-555555555555";
const HOOKLESS_CODEX = {
  provider: "codex",
  sessionId: "66666666-6666-4666-8666-666666666666",
  model: "gpt-5.4",
  effort: "high",
  permission: "yolo",
};
const SLOW_IDENTITY_CODEX = {
  provider: "codex",
  sessionId: "77777777-7777-4777-8777-777777777777",
  model: "gpt-5.4",
  effort: "medium",
  permission: "yolo",
};
const CURSOR = {
  provider: "cursor",
  sessionId: "9a9a9a9a-9a9a-49a9-89a9-9a9a9a9a9a9a",
};
const HOOKLESS_CURSOR = {
  provider: "cursor",
  sessionId: "88888888-8888-4888-8888-888888888888",
};
// Phase 0 increment 0.11: Claude sessions whose permission mode was never
// recorded (no permission_mode on their SessionStart, none in their
// transcripts). One resumes on a probe boot, the other on the owner's =1 boot.
const UNRECORDED_ASK = {
  provider: "claude",
  sessionId: "99999999-9999-4999-8999-999999999999",
  model: "claude-sonnet-4-6",
  effort: "medium",
};
const UNRECORDED_OWNER = {
  provider: "claude",
  sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  model: "claude-opus-4-1",
  effort: "high",
};

// Reaped: the fake agents and their wrappers run out of it.
const outerRoot = tmpDir("agent-resume", { reap: true });
const fakeBin = path.join(outerRoot, "fake-bin");
const nestedCodex = path.join(outerRoot, "nested", "codex");
const viewerBin = path.join(outerRoot, "viewer-bin");
const controlDir = path.join(outerRoot, "controls");
const codexRoot = path.join(outerRoot, "codex-sessions");
const claudeRoot = path.join(outerRoot, "claude-projects");
const claudeConfig = path.join(outerRoot, "claude-config");
const codexStateDb = path.join(outerRoot, "state_5.sqlite");
const invocationLog = path.join(outerRoot, "invocations.jsonl");
const slowIdentityGate = path.join(outerRoot, "release-slow-identity");
const codexTranscript = path.join(
  codexRoot,
  "2026",
  "07",
  "29",
  `rollout-probe-${CODEX.sessionId}.jsonl`,
);
const claudeTranscript = path.join(
  claudeRoot,
  "probe-project",
  `${CLAUDE.sessionId}.jsonl`,
);
const exitedTranscript = path.join(
  claudeRoot,
  "exit-project",
  `${EXITED_WHILE_DOWN.sessionId}.jsonl`,
);
const unrecordedTranscript = (session) =>
  path.join(claudeRoot, "unrecorded-project", `${session.sessionId}.jsonl`);
const mismatchTargetTranscript = path.join(
  codexRoot,
  "2026",
  "07",
  "29",
  `rollout-mismatch-target-${MISMATCH_TARGET.sessionId}.jsonl`,
);
const mismatchReportedTranscript = path.join(
  codexRoot,
  "2026",
  "07",
  "29",
  `rollout-mismatch-reported-${MISMATCH_REPORTED_ID}.jsonl`,
);
const hooklessCodexTranscript = path.join(
  codexRoot,
  "2026",
  "07",
  "29",
  `rollout-hookless-${HOOKLESS_CODEX.sessionId}.jsonl`,
);
const slowIdentityCodexTranscript = path.join(
  codexRoot,
  "2026",
  "07",
  "29",
  `rollout-slow-identity-${SLOW_IDENTITY_CODEX.sessionId}.jsonl`,
);
const cursorChatRoot = path.join(outerRoot, "cursor-chats");
const cursorStore = path.join(
  cursorChatRoot,
  "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd",
  CURSOR.sessionId,
  "store.db",
);
const hooklessCursorStore = path.join(
  cursorChatRoot,
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  HOOKLESS_CURSOR.sessionId,
  "store.db",
);

const fakeAgentSource = `#!/usr/bin/env node
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const basename = path.basename(process.argv[1]);
const provider =
  basename === "agent" || basename === "cursor-agent" ? "cursor" : basename;
const prefix = "FAKE_" + provider.toUpperCase();
const args = process.argv.slice(2);
const signalUrl = process.env.REPORT_VIEWER_SIGNAL_URL;
const terminalId =
  (signalUrl.match(/\\/terminals\\/([^/]+)\\/signal/) || [])[1] || "";
let control = {};
try {
  control = JSON.parse(
    fs.readFileSync(
      path.join(process.env.FAKE_AGENT_CONTROL_DIR, terminalId + ".json"),
      "utf8",
    ),
  );
} catch {
  // Most terminals use the provider defaults below.
}
const isResume =
  provider === "codex" ? args.includes("resume") : args.includes("--resume");
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : null;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionId =
  (provider === "codex" ? args.find((arg) => uuid.test(arg)) : valueAfter("--resume")) ||
  control.sessionId ||
  process.env[prefix + "_SESSION_ID"];
const model =
  valueAfter("--model") || control.model || process.env[prefix + "_MODEL"];
const mismatch =
  isResume && control.mismatchFile && fs.existsSync(control.mismatchFile);
const reportedSessionId = mismatch
  ? control.mismatchSessionId
  : sessionId;
const transcriptPath = mismatch
  ? control.mismatchTranscript
  : control.transcript || process.env[prefix + "_TRANSCRIPT"];
const heldCodexTranscripts = new Set();
const holdCodexTranscript = (candidate) => {
  if (!candidate || heldCodexTranscripts.has(candidate)) return;
  fs.openSync(candidate, "r");
  heldCodexTranscripts.add(candidate);
};
if (provider === "claude" && process.env.FAKE_CLAUDE_NESTED_CODEX) {
  // A root agent may run another provider CLI as a nested tool. It shares the
  // foreground process group but must never replace the root Claude identity
  // during server-restart process reconciliation.
  spawn(
    process.execPath,
    [process.env.FAKE_CLAUDE_NESTED_CODEX],
    { stdio: "inherit" },
  ).unref();
}
const identityDelayMs = Math.max(0, Number(control.identityDelayMs) || 0);
const identityGateFile =
  typeof control.identityGateFile === "string" ? control.identityGateFile : "";
const identityDeferred = identityDelayMs > 0 || Boolean(identityGateFile);
if ((provider === "codex" || provider === "cursor") && !identityDeferred) {
  // Codex keeps its rollout JSONL open. Cursor keeps ~/.cursor/chats/<hash>/<uuid>/store.db
  // open. Mirror that so server-restart identity bootstrap exercises lsof.
  try {
    holdCodexTranscript(transcriptPath);
  } catch {}
} else if (process.env.CLAUDE_CONFIG_DIR) {
  // Claude publishes an exact pid -> UUID map used by rollout bootstrap.
  try {
    const sessionsDir = path.join(process.env.CLAUDE_CONFIG_DIR, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const localProcStart = execFileSync(
      "ps",
      ["-p", String(process.pid), "-o", "lstart="],
      { encoding: "utf8" },
    ).trim();
    const processStartedAt = Date.parse(localProcStart);
    // Claude records this after application initialization. Reproduce the
    // reboot incident's just-under-four-second registration lag in the map.
    const startedAt = processStartedAt + 3997;
    const procStart = new Date(processStartedAt)
      .toUTCString()
      .replace(/ GMT$/, "");
    fs.writeFileSync(
      path.join(sessionsDir, String(process.pid) + ".json"),
      JSON.stringify({
        pid: process.pid,
        sessionId,
        cwd: process.cwd(),
        startedAt,
        procStart,
      }),
    );
  } catch {}
}
const invocation = {
  provider,
  args,
  pid: process.pid,
  terminalId,
  source: isResume ? "resume" : "startup",
  sessionId,
  reportedSessionId,
  model,
  invocationToken:
    process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || null,
};
fs.appendFileSync(process.env.FAKE_AGENT_INVOCATION_LOG, JSON.stringify(invocation) + "\\n");

(async () => {
  if (identityGateFile) {
    while (!fs.existsSync(identityGateFile)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } else if (identityDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, identityDelayMs));
  }
  if (identityDeferred) {
    if (provider === "codex" || provider === "cursor") {
      holdCodexTranscript(transcriptPath);
    }
  }
  const invocationToken =
    process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "";
  const response = control.skipSessionStart
    ? { ok: true }
    : await fetch(
    signalUrl +
      (signalUrl.includes("?") ? "&" : "?") +
      "type=" +
      provider +
      "-session-start" +
      (invocationToken
        ? "&invocation=" + encodeURIComponent(invocationToken)
        : ""),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: reportedSessionId,
        transcript_path: transcriptPath,
        cwd: process.cwd(),
        source: invocation.source,
        model,
        ...(control.omitPermissionMode
          ? {}
          : { permission_mode: "bypassPermissions" }),
      }),
    },
    );
  if (!response.ok) throw new Error("SessionStart POST failed: " + response.status);
  process.stdout.write("FAKE-" + provider + "-" + invocation.source + "-READY\\r\\n");
  setInterval(() => {
    if (provider === "codex") {
      try {
        const switched = JSON.parse(
          fs.readFileSync(
            path.join(
              process.env.FAKE_AGENT_CONTROL_DIR,
              terminalId + ".switch.json",
            ),
            "utf8",
          ),
        );
        holdCodexTranscript(switched.transcript);
      } catch {}
    }
    if (control.exitFile && fs.existsSync(control.exitFile)) process.exit(0);
  }, 50);
})().catch((error) => {
  process.stderr.write("fake " + provider + ": " + error.message + "\\n");
  process.exit(70);
});
`;

function writeJsonl(filePath, records) {
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
  fsSync.writeFileSync(
    filePath,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
  );
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function codexStateRow(session, rolloutPath) {
  return [
    sqlString(session.sessionId),
    sqlString(rolloutPath),
    sqlString("openai"),
    sqlString(os.homedir()),
    sqlString(JSON.stringify({ type: "disabled" })),
    sqlString("never"),
    sqlString(session.model),
    sqlString(session.effort),
    String(Math.floor(Date.now() / 1000)),
    String(Date.now()),
  ].join(",");
}

function readInvocations(provider) {
  let text = "";
  try {
    text = fsSync.readFileSync(invocationLog, "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => !provider || entry.provider === provider);
}

function readSessionInvocations(sessionId) {
  return readInvocations().filter((entry) => entry.sessionId === sessionId);
}

async function waitUntil(label, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const result = await predicate();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${label} timed out${lastError ? `: ${lastError.message}` : ""}`,
      );
    }
    await sleep(75);
  }
}

async function terminalById(harness, id) {
  const response = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals`,
  );
  if (!response.ok) throw new Error(`terminal list failed: ${response.status}`);
  return (await response.json()).terminals.find((terminal) => terminal.id === id);
}

async function postAgentSignal(
  harness,
  terminalId,
  type,
  payload,
  invocationToken = null,
) {
  const query = new URLSearchParams({ type });
  if (invocationToken) query.set("invocation", invocationToken);
  return fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${terminalId}/signal?${query}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
}

async function waitForRecovery(harness, id, expected, state = null) {
  return waitUntil(`${expected.provider} recovery metadata`, async () => {
    const terminal = await terminalById(harness, id);
    const recovery = terminal?.agentRecovery;
    if (
      recovery?.provider === expected.provider &&
      recovery.sessionId === expected.sessionId &&
      (expected.model == null || recovery.model === expected.model) &&
      (expected.effort == null || recovery.effort === expected.effort) &&
      (expected.permission == null ||
        recovery.permission === expected.permission) &&
      recovery.foregroundActive === true &&
      (!state || recovery.state === state)
    ) {
      return recovery;
    }
    return null;
  });
}

async function waitForRecoveryState(harness, id, predicate, label) {
  return waitUntil(label, async () => {
    const terminal = await terminalById(harness, id);
    return predicate(terminal?.agentRecovery) ? terminal.agentRecovery : null;
  });
}

function hasPair(args, flag, value) {
  return args.some(
    (argument, index) => argument === flag && args[index + 1] === value,
  );
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killOuterProcesses() {
  await new Promise((resolve) => {
    const child = spawn("pkill", ["-9", "-f", outerRoot], { stdio: "ignore" });
    child.on("exit", resolve);
    child.on("error", resolve);
  });
}

async function killTerminalHost(harness, terminal) {
  const socketPath = path.join(
    harness.stateDir,
    "ptyhost",
    `${terminal.id.slice(0, 13)}.sock`,
  );
  await new Promise((resolve) => {
    const child = spawn("pkill", ["-9", "-f", socketPath], { stdio: "ignore" });
    child.on("exit", resolve);
    child.on("error", resolve);
  });
  await sleep(350);
}

function writeControl(terminalId, control) {
  fsSync.writeFileSync(
    path.join(controlDir, `${terminalId}.json`),
    `${JSON.stringify(control, null, 2)}\n`,
  );
}

async function pointFakeCodexAt(pid, terminalId, transcript) {
  const realTranscript = fsSync.realpathSync(transcript);
  fsSync.writeFileSync(
    path.join(controlDir, `${terminalId}.switch.json`),
    `${JSON.stringify({ transcript })}\n`,
  );
  const now = new Date();
  fsSync.utimesSync(transcript, now, now);
  await waitUntil("fake Codex to open switched transcript", () => {
    try {
      return execFileSync("lsof", ["-Fn", "-p", String(pid)], {
        encoding: "utf8",
      })
        .split("\n")
        .includes(`n${realTranscript}`);
    } catch {
      return false;
    }
  });
}

function pointFakeClaudeAt(pid, sessionId) {
  const mapPath = path.join(claudeConfig, "sessions", `${pid}.json`);
  const record = JSON.parse(fsSync.readFileSync(mapPath, "utf8"));
  fsSync.writeFileSync(
    mapPath,
    `${JSON.stringify({ ...record, sessionId })}\n`,
  );
}

function overwriteRegistryAgentResume(harness, sourceId, targetId) {
  const registryPath = path.join(harness.stateDir, "terminals.json");
  const registry = JSON.parse(fsSync.readFileSync(registryPath, "utf8"));
  const source = registry.terminals.find((terminal) => terminal.id === sourceId);
  const target = registry.terminals.find((terminal) => terminal.id === targetId);
  if (!source?.agentResume || !target) {
    throw new Error("unable to prepare duplicate recovery registry fixture");
  }
  target.agentResume = {
    ...source.agentResume,
    foregroundActive: true,
    updatedAt: new Date().toISOString(),
  };
  fsSync.writeFileSync(
    registryPath,
    `${JSON.stringify(registry, null, 2)}\n`,
  );
  // Ptyhost keeps raw shell markers in its daemon-owned transcript. Make this
  // synthetic dormant fixture end in the same foreground marker as a real
  // agent whose host died, rather than the fresh shell's preceding precmd.
  fsSync.appendFileSync(
    path.join(harness.stateDir, "transcripts", `${targetId}.log`),
    "\x1b]777;rv;preexec;codex\x07",
  );
}

fsSync.mkdirSync(fakeBin, { recursive: true });
fsSync.mkdirSync(path.dirname(nestedCodex), { recursive: true });
fsSync.mkdirSync(controlDir, { recursive: true });
for (const provider of ["codex", "claude", "agent"]) {
  fsSync.writeFileSync(path.join(fakeBin, provider), fakeAgentSource, {
    mode: 0o755,
  });
}
fsSync.writeFileSync(path.join(fakeBin, "cursor-agent"), fakeAgentSource, {
  mode: 0o755,
});
fsSync.mkdirSync(path.dirname(cursorStore), { recursive: true });
fsSync.writeFileSync(cursorStore, "");
fsSync.writeFileSync(
  path.join(path.dirname(cursorStore), "meta.json"),
  JSON.stringify({ cwd: os.homedir(), schemaVersion: 1 }),
);
fsSync.mkdirSync(path.dirname(hooklessCursorStore), { recursive: true });
fsSync.writeFileSync(hooklessCursorStore, "");
fsSync.writeFileSync(
  path.join(path.dirname(hooklessCursorStore), "meta.json"),
  JSON.stringify({ cwd: os.homedir(), schemaVersion: 1 }),
);
fsSync.writeFileSync(
  nestedCodex,
  "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n",
  { mode: 0o755 },
);

writeJsonl(codexTranscript, [
  {
    type: "session_meta",
    payload: { id: CODEX.sessionId, cwd: os.homedir() },
  },
  {
    type: "turn_context",
    payload: {
      model: CODEX.model,
      effort: CODEX.effort,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
      cwd: os.homedir(),
      workspace_roots: [],
    },
  },
]);
writeJsonl(claudeTranscript, [
  {
    type: "permission-mode",
    permissionMode: "bypassPermissions",
    sessionId: CLAUDE.sessionId,
  },
  {
    type: "assistant",
    effort: CLAUDE.effort,
    message: { model: CLAUDE.model },
    sessionId: CLAUDE.sessionId,
  },
]);
writeJsonl(exitedTranscript, [
  {
    type: "permission-mode",
    permissionMode: "bypassPermissions",
    sessionId: EXITED_WHILE_DOWN.sessionId,
  },
  {
    type: "assistant",
    effort: EXITED_WHILE_DOWN.effort,
    message: { model: EXITED_WHILE_DOWN.model },
    sessionId: EXITED_WHILE_DOWN.sessionId,
  },
]);
// No permission-mode record: the mode stays unrecorded.
for (const session of [UNRECORDED_ASK, UNRECORDED_OWNER]) {
  writeJsonl(unrecordedTranscript(session), [
    {
      type: "assistant",
      effort: session.effort,
      message: { model: session.model },
      sessionId: session.sessionId,
    },
  ]);
}
writeJsonl(mismatchTargetTranscript, [
  {
    type: "session_meta",
    payload: { id: MISMATCH_TARGET.sessionId, cwd: os.homedir() },
  },
  {
    type: "turn_context",
    payload: {
      model: MISMATCH_TARGET.model,
      effort: MISMATCH_TARGET.effort,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
      cwd: os.homedir(),
      workspace_roots: [],
    },
  },
]);
writeJsonl(mismatchReportedTranscript, [
  {
    type: "session_meta",
    payload: { id: MISMATCH_REPORTED_ID, cwd: os.homedir() },
  },
  {
    type: "turn_context",
    payload: {
      model: MISMATCH_TARGET.model,
      effort: MISMATCH_TARGET.effort,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
      cwd: os.homedir(),
      workspace_roots: [],
    },
  },
]);
writeJsonl(hooklessCodexTranscript, [
  {
    type: "session_meta",
    payload: { id: HOOKLESS_CODEX.sessionId, cwd: os.homedir() },
  },
  {
    type: "turn_context",
    payload: {
      model: HOOKLESS_CODEX.model,
      effort: HOOKLESS_CODEX.effort,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
      cwd: os.homedir(),
      workspace_roots: [],
    },
  },
]);
writeJsonl(slowIdentityCodexTranscript, [
  {
    type: "session_meta",
    payload: { id: SLOW_IDENTITY_CODEX.sessionId, cwd: os.homedir() },
  },
  {
    type: "turn_context",
    payload: {
      model: SLOW_IDENTITY_CODEX.model,
      effort: SLOW_IDENTITY_CODEX.effort,
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
      permission_profile: { type: "disabled" },
      cwd: os.homedir(),
      workspace_roots: [],
    },
  },
]);
execFileSync("sqlite3", [
  codexStateDb,
  [
    "CREATE TABLE threads (",
    "id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL,",
    "model_provider TEXT NOT NULL, cwd TEXT NOT NULL,",
    "sandbox_policy TEXT NOT NULL, approval_mode TEXT NOT NULL,",
    "model TEXT, reasoning_effort TEXT,",
    "updated_at INTEGER NOT NULL, updated_at_ms INTEGER",
    ");",
    "INSERT INTO threads VALUES",
    `(${codexStateRow(CODEX, codexTranscript)}),`,
    `(${codexStateRow(MISMATCH_TARGET, mismatchTargetTranscript)}),`,
    `(${codexStateRow(
      { ...MISMATCH_TARGET, sessionId: MISMATCH_REPORTED_ID },
      mismatchReportedTranscript,
    )}),`,
    `(${codexStateRow(HOOKLESS_CODEX, hooklessCodexTranscript)}),`,
    `(${codexStateRow(
      SLOW_IDENTITY_CODEX,
      slowIdentityCodexTranscript,
    )});`,
  ].join(" "),
]);

let harness = null;
const viewers = [];
try {
  harness = await bootProbeServer({
    graceMs: 500,
    env: {
      REPORT_VIEWER_BIN_DIR_OVERRIDE: viewerBin,
      REPORT_VIEWER_REAL_CODEX: path.join(fakeBin, "codex"),
      REPORT_VIEWER_REAL_CLAUDE: path.join(fakeBin, "claude"),
      REPORT_VIEWER_REAL_AGENT: path.join(fakeBin, "agent"),
      REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT: codexRoot,
      REPORT_VIEWER_CURSOR_CHAT_ROOT: cursorChatRoot,
      REPORT_VIEWER_CODEX_STATE_DB: codexStateDb,
      REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: claudeRoot,
      CLAUDE_CONFIG_DIR: claudeConfig,
      FAKE_AGENT_INVOCATION_LOG: invocationLog,
      FAKE_AGENT_CONTROL_DIR: controlDir,
      FAKE_CODEX_SESSION_ID: CODEX.sessionId,
      FAKE_CODEX_MODEL: CODEX.model,
      FAKE_CODEX_TRANSCRIPT: codexTranscript,
      FAKE_CLAUDE_SESSION_ID: CLAUDE.sessionId,
      FAKE_CLAUDE_MODEL: CLAUDE.model,
      FAKE_CLAUDE_TRANSCRIPT: claudeTranscript,
      FAKE_CLAUDE_NESTED_CODEX: nestedCodex,
      FAKE_CURSOR_SESSION_ID: CURSOR.sessionId,
      FAKE_CURSOR_TRANSCRIPT: cursorStore,
    },
  });

  const codexTerminal = await harness.createTerminal({ cols: 100, rows: 28 });
  const claudeTerminal = await harness.createTerminal({ cols: 100, rows: 28 });
  const cursorTerminal = await harness.createTerminal({ cols: 100, rows: 28 });
  const codexViewer = await connectTerminal(harness.port, codexTerminal.id);
  const claudeViewer = await connectTerminal(harness.port, claudeTerminal.id);
  const cursorViewer = await connectTerminal(harness.port, cursorTerminal.id);
  viewers.push(codexViewer, claudeViewer, cursorViewer);
  await Promise.all([
    codexViewer.settle(700, 10000),
    claudeViewer.settle(700, 10000),
    cursorViewer.settle(700, 10000),
  ]);

  codexViewer.send("codex\r");
  claudeViewer.send("claude\r");
  cursorViewer.send("agent\r");
  await waitUntil(
    "initial fake agent launches",
    () =>
      readSessionInvocations(CODEX.sessionId).length === 1 &&
      readSessionInvocations(CLAUDE.sessionId).length === 1 &&
      readSessionInvocations(CURSOR.sessionId).length === 1,
  );
  const initialCodexRecovery = await waitForRecovery(
    harness,
    codexTerminal.id,
    CODEX,
    "tracked",
  );
  const initialClaudeRecovery = await waitForRecovery(
    harness,
    claudeTerminal.id,
    CLAUDE,
    "tracked",
  );
  const initialCursorRecovery = await waitForRecovery(
    harness,
    cursorTerminal.id,
    CURSOR,
    "tracked",
  );
  check(
    "Codex SessionStart captures exact model, effort, yolo permission, and session",
    Boolean(initialCodexRecovery),
  );
  check(
    "Claude SessionStart captures exact model, effort, permission, and session",
    Boolean(initialClaudeRecovery),
  );
  check(
    "Cursor SessionStart captures the conversation UUID without inventing model/effort",
    Boolean(initialCursorRecovery) &&
      initialCursorRecovery.model == null &&
      initialCursorRecovery.effort == null,
  );

  const initialClaudeInvocation =
    readSessionInvocations(CLAUDE.sessionId)[0];
  pointFakeClaudeAt(
    initialClaudeInvocation.pid,
    EXITED_WHILE_DOWN.sessionId,
  );
  const claudeResumeSwitch = await postAgentSignal(
    harness,
    claudeTerminal.id,
    "claude-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: EXITED_WHILE_DOWN.sessionId,
      transcript_path: exitedTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: EXITED_WHILE_DOWN.model,
      permission_mode: "bypassPermissions",
    },
    initialClaudeInvocation.invocationToken,
  );
  const switchedClaude = await terminalById(harness, claudeTerminal.id);
  pointFakeClaudeAt(initialClaudeInvocation.pid, CLAUDE.sessionId);
  const claudeResumeSwitchBack = await postAgentSignal(
    harness,
    claudeTerminal.id,
    "claude-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: CLAUDE.sessionId,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: CLAUDE.model,
      permission_mode: "bypassPermissions",
    },
    initialClaudeInvocation.invocationToken,
  );
  const switchedClaudeBack = await terminalById(
    harness,
    claudeTerminal.id,
  );
  check(
    "Claude interactive /resume switches the tracked UUID within one invocation",
    claudeResumeSwitch.ok &&
      switchedClaude?.agentRecovery?.sessionId ===
        EXITED_WHILE_DOWN.sessionId &&
      claudeResumeSwitchBack.ok &&
      switchedClaudeBack?.agentRecovery?.sessionId === CLAUDE.sessionId,
    JSON.stringify({
      switched: switchedClaude?.agentRecovery,
      switchedBack: switchedClaudeBack?.agentRecovery,
    }),
  );

  // Long-lived terminals launched before SessionStart injection still carry
  // the root Stop hook. A verified root-process identity refresh on Stop must
  // therefore migrate an in-TUI switch instead of leaving the pre-switch UUID
  // armed for a later reboot.
  pointFakeClaudeAt(
    initialClaudeInvocation.pid,
    EXITED_WHILE_DOWN.sessionId,
  );
  const claudeLegacyStopSwitch = await postAgentSignal(
    harness,
    claudeTerminal.id,
    "stop",
    {
      hook_event_name: "Stop",
      session_id: EXITED_WHILE_DOWN.sessionId,
      transcript_path: exitedTranscript,
      cwd: os.homedir(),
      model: EXITED_WHILE_DOWN.model,
      permission_mode: "bypassPermissions",
    },
    initialClaudeInvocation.invocationToken,
  );
  const stoppedClaudeSwitch = await terminalById(
    harness,
    claudeTerminal.id,
  );
  pointFakeClaudeAt(initialClaudeInvocation.pid, CLAUDE.sessionId);
  const claudeLegacyStopSwitchBack = await postAgentSignal(
    harness,
    claudeTerminal.id,
    "stop",
    {
      hook_event_name: "Stop",
      session_id: CLAUDE.sessionId,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      model: CLAUDE.model,
      permission_mode: "bypassPermissions",
    },
    initialClaudeInvocation.invocationToken,
  );
  const stoppedClaudeSwitchBack = await terminalById(
    harness,
    claudeTerminal.id,
  );
  check(
    "Claude root Stop refreshes a legacy in-TUI session switch",
    claudeLegacyStopSwitch.ok &&
      stoppedClaudeSwitch?.agentRecovery?.sessionId ===
        EXITED_WHILE_DOWN.sessionId &&
      claudeLegacyStopSwitchBack.ok &&
      stoppedClaudeSwitchBack?.agentRecovery?.sessionId ===
        CLAUDE.sessionId,
    JSON.stringify({
      switched: stoppedClaudeSwitch?.agentRecovery,
      switchedBack: stoppedClaudeSwitchBack?.agentRecovery,
    }),
  );

  const initialCodexInvocation =
    readSessionInvocations(CODEX.sessionId)[0];
  await pointFakeCodexAt(
    initialCodexInvocation.pid,
    codexTerminal.id,
    mismatchTargetTranscript,
  );
  const codexResumeSwitch = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: MISMATCH_TARGET.sessionId,
      transcript_path: mismatchTargetTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: MISMATCH_TARGET.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const switchedCodex = await terminalById(harness, codexTerminal.id);
  await pointFakeCodexAt(
    initialCodexInvocation.pid,
    codexTerminal.id,
    codexTranscript,
  );
  const codexResumeSwitchBack = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: CODEX.sessionId,
      transcript_path: codexTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: CODEX.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const switchedCodexBack = await terminalById(
    harness,
    codexTerminal.id,
  );
  check(
    "Codex interactive /resume switches the tracked UUID within one invocation",
    codexResumeSwitch.ok &&
      switchedCodex?.agentRecovery?.sessionId ===
        MISMATCH_TARGET.sessionId &&
      codexResumeSwitchBack.ok &&
      switchedCodexBack?.agentRecovery?.sessionId === CODEX.sessionId,
    JSON.stringify({
      switched: switchedCodex?.agentRecovery,
      switchedBack: switchedCodexBack?.agentRecovery,
    }),
  );

  await pointFakeCodexAt(
    initialCodexInvocation.pid,
    codexTerminal.id,
    mismatchTargetTranscript,
  );
  const codexLegacyStopSwitch = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-stop",
    {
      hook_event_name: "Stop",
      session_id: MISMATCH_TARGET.sessionId,
      transcript_path: mismatchTargetTranscript,
      cwd: os.homedir(),
      model: MISMATCH_TARGET.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const stoppedCodexSwitch = await terminalById(harness, codexTerminal.id);
  await pointFakeCodexAt(
    initialCodexInvocation.pid,
    codexTerminal.id,
    codexTranscript,
  );
  const codexLegacyStopSwitchBack = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-stop",
    {
      hook_event_name: "Stop",
      session_id: CODEX.sessionId,
      transcript_path: codexTranscript,
      cwd: os.homedir(),
      model: CODEX.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const stoppedCodexSwitchBack = await terminalById(
    harness,
    codexTerminal.id,
  );
  check(
    "Codex root Stop refreshes a legacy in-TUI session switch",
    codexLegacyStopSwitch.ok &&
      stoppedCodexSwitch?.agentRecovery?.sessionId ===
        MISMATCH_TARGET.sessionId &&
      codexLegacyStopSwitchBack.ok &&
      stoppedCodexSwitchBack?.agentRecovery?.sessionId === CODEX.sessionId,
    JSON.stringify({
      switched: stoppedCodexSwitch?.agentRecovery,
      switchedBack: stoppedCodexSwitchBack?.agentRecovery,
    }),
  );

  const nestedSessionStart = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: MISMATCH_REPORTED_ID,
      transcript_path: mismatchReportedTranscript,
      cwd: os.homedir(),
      source: "startup",
      model: MISMATCH_TARGET.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const nestedResumeSessionStart = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: MISMATCH_REPORTED_ID,
      transcript_path: mismatchReportedTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: MISMATCH_TARGET.model,
    },
    initialCodexInvocation.invocationToken,
  );
  const staleStop = await postAgentSignal(
    harness,
    codexTerminal.id,
    "codex-stop",
    {
      hook_event_name: "Stop",
      session_id: MISMATCH_REPORTED_ID,
      transcript_path: mismatchReportedTranscript,
      cwd: os.homedir(),
    },
    initialCodexInvocation.invocationToken,
  );
  const afterStaleHooks = await terminalById(harness, codexTerminal.id);
  check(
    "nested startup/resume and mismatched Stop hooks cannot replace the root UUID",
    nestedSessionStart.status === 202 &&
      nestedResumeSessionStart.status === 202 &&
      staleStop.status === 202 &&
      afterStaleHooks?.agentRecovery?.sessionId === CODEX.sessionId &&
      afterStaleHooks.agentRecovery.foregroundActive === true,
    JSON.stringify({
      sessionStartStatus: nestedSessionStart.status,
      resumeSessionStartStatus: nestedResumeSessionStart.status,
      stopStatus: staleStop.status,
      recovery: afterStaleHooks?.agentRecovery,
    }),
  );

  const hooklessTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(hooklessTerminal.id, {
    sessionId: HOOKLESS_CODEX.sessionId,
    model: HOOKLESS_CODEX.model,
    transcript: hooklessCodexTranscript,
    skipSessionStart: true,
  });
  const hooklessViewer = await connectTerminal(
    harness.port,
    hooklessTerminal.id,
  );
  await hooklessViewer.settle(700, 10000);
  hooklessViewer.send("codex\r");
  await waitUntil(
    "hookless Codex launch",
    () => readSessionInvocations(HOOKLESS_CODEX.sessionId).length === 1,
  );
  const hooklessRecovery = await waitForRecovery(
    harness,
    hooklessTerminal.id,
    HOOKLESS_CODEX,
    "tracked",
  );
  check(
    "a missed SessionStart is backfilled from the same foreground process",
    Boolean(hooklessRecovery),
  );
  hooklessViewer.close();
  await harness.deleteTerminal(hooklessTerminal.id);
  await sleep(250);

  const hooklessCursorTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(hooklessCursorTerminal.id, {
    sessionId: HOOKLESS_CURSOR.sessionId,
    transcript: hooklessCursorStore,
    skipSessionStart: true,
  });
  const hooklessCursorViewer = await connectTerminal(
    harness.port,
    hooklessCursorTerminal.id,
  );
  await hooklessCursorViewer.settle(700, 10000);
  hooklessCursorViewer.send("agent\r");
  await waitUntil(
    "hookless Cursor launch",
    () => readSessionInvocations(HOOKLESS_CURSOR.sessionId).length === 1,
  );
  const hooklessCursorRecovery = await waitForRecovery(
    harness,
    hooklessCursorTerminal.id,
    HOOKLESS_CURSOR,
    "tracked",
  );
  check(
    "a missed Cursor SessionStart is backfilled from the open store.db",
    Boolean(hooklessCursorRecovery),
  );
  hooklessCursorViewer.close();
  await harness.deleteTerminal(hooklessCursorTerminal.id);
  await sleep(250);

  // Keep a second exact Codex session live through the ordinary restart, then
  // kill it with the full-host reboot below. It becomes the same-UUID dormant
  // recovery candidate for the delayed-identity safety regression.
  const savedSlowIdentityTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(savedSlowIdentityTerminal.id, {
    sessionId: SLOW_IDENTITY_CODEX.sessionId,
    model: SLOW_IDENTITY_CODEX.model,
    transcript: slowIdentityCodexTranscript,
  });
  const savedSlowIdentityViewer = await connectTerminal(
    harness.port,
    savedSlowIdentityTerminal.id,
  );
  viewers.push(savedSlowIdentityViewer);
  await savedSlowIdentityViewer.settle(700, 10000);
  savedSlowIdentityViewer.send("codex\r");
  await waitUntil(
    "saved slow-identity Codex launch",
    () => readSessionInvocations(SLOW_IDENTITY_CODEX.sessionId).length === 1,
  );
  await waitForRecovery(
    harness,
    savedSlowIdentityTerminal.id,
    SLOW_IDENTITY_CODEX,
    "tracked",
  );

  for (const viewer of viewers.splice(0)) viewer.close();
  await sleep(250);
  await harness.restart();
  await sleep(1200);
  check(
    "ordinary server restart does not relaunch either live agent",
    readSessionInvocations(CODEX.sessionId).length === 1 &&
      readSessionInvocations(CLAUDE.sessionId).length === 1 &&
      readSessionInvocations(CURSOR.sessionId).length === 1,
    `codex=${readSessionInvocations(CODEX.sessionId).length}, claude=${readSessionInvocations(CLAUDE.sessionId).length}, cursor=${readSessionInvocations(CURSOR.sessionId).length}`,
  );
  check(
    "agent recovery metadata survives an ordinary server restart",
    Boolean(
      await waitForRecovery(harness, codexTerminal.id, CODEX, "tracked"),
    ) &&
      Boolean(
        await waitForRecovery(
          harness,
          claudeTerminal.id,
          CLAUDE,
          "tracked",
        ),
      ) &&
      Boolean(
        await waitForRecovery(
          harness,
          cursorTerminal.id,
          CURSOR,
          "tracked",
        ),
      ),
  );

  // The provider processes survived the server restart with the invocation
  // tokens inherited at their original shell preexec. Boot reconciliation must
  // keep those tokens current: retiring either one makes the exact root Stop a
  // stale 202 and leaves completion waiting on the 120s quiet fallback.
  const postRestartCodexViewer = await connectTerminal(
    harness.port,
    codexTerminal.id,
  );
  const postRestartClaudeViewer = await connectTerminal(
    harness.port,
    claudeTerminal.id,
  );
  viewers.push(postRestartCodexViewer, postRestartClaudeViewer);
  await Promise.all([
    postRestartCodexViewer.settle(300, 5000),
    postRestartClaudeViewer.settle(300, 5000),
  ]);
  postRestartCodexViewer.send("post-restart turn\r");
  postRestartClaudeViewer.send("post-restart turn\r");
  await waitUntil("post-restart turns to start", async () => {
    const [codex, claude] = await Promise.all([
      terminalById(harness, codexTerminal.id),
      terminalById(harness, claudeTerminal.id),
    ]);
    return (
      codex?.activity?.state === "running" &&
      claude?.activity?.state === "running"
    );
  });
  const [postRestartCodexStop, postRestartClaudeStop] = await Promise.all([
    postAgentSignal(
      harness,
      codexTerminal.id,
      "codex-stop",
      {
        hook_event_name: "Stop",
        session_id: CODEX.sessionId,
        transcript_path: codexTranscript,
        cwd: os.homedir(),
        model: CODEX.model,
      },
      initialCodexInvocation.invocationToken,
    ),
    postAgentSignal(
      harness,
      claudeTerminal.id,
      "stop",
      {
        hook_event_name: "Stop",
        session_id: CLAUDE.sessionId,
        transcript_path: claudeTranscript,
        cwd: os.homedir(),
        model: CLAUDE.model,
        permission_mode: "bypassPermissions",
      },
      initialClaudeInvocation.invocationToken,
    ),
  ]);
  check(
    "surviving agents keep their exact Stop tokens across a server restart",
    postRestartCodexStop.status === 200 && postRestartClaudeStop.status === 200,
    `codex=${postRestartCodexStop.status}, claude=${postRestartClaudeStop.status}`,
  );
  let postRestartStopsFinished = false;
  if (
    postRestartCodexStop.status === 200 &&
    postRestartClaudeStop.status === 200
  ) {
    postRestartStopsFinished = Boolean(
      await waitUntil(
        "post-restart exact Stops to settle",
        async () => {
          const [codex, claude] = await Promise.all([
            terminalById(harness, codexTerminal.id),
            terminalById(harness, claudeTerminal.id),
          ]);
          return (
            codex?.activity?.state === "finished" &&
            claude?.activity?.state === "finished"
          );
        },
        8000,
      ),
    );
  }
  check(
    "accepted post-restart Stops settle promptly instead of using the fallback",
    postRestartStopsFinished,
  );
  postRestartCodexViewer.close();
  postRestartClaudeViewer.close();

  const initialPids = readInvocations().map((entry) => entry.pid);
  await harness.stop();
  await harness.killSessionHosts();
  await waitUntil(
    "old agent processes to die with their terminal hosts",
    () => initialPids.every((pid) => !pidAlive(pid)),
    8000,
  );
  await harness.start();
  await sleep(1200);
  check(
    "after a full reboot both agents remain dormant with no viewer",
    readSessionInvocations(CODEX.sessionId).length === 1 &&
      readSessionInvocations(CLAUDE.sessionId).length === 1 &&
      readSessionInvocations(CURSOR.sessionId).length === 1,
    `codex=${readSessionInvocations(CODEX.sessionId).length}, claude=${readSessionInvocations(CLAUDE.sessionId).length}, cursor=${readSessionInvocations(CURSOR.sessionId).length}`,
  );

  // A live Codex can exist before its slow startup publishes an exact UUID or
  // opens its rollout. Hold that uncertainty behind an explicit gate while two
  // saved sessions are viewed: a DIFFERENT UUID must later resume, while the
  // SAME UUID must remain fail-closed as a proven duplicate.
  const slowIdentityTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(slowIdentityTerminal.id, {
    sessionId: SLOW_IDENTITY_CODEX.sessionId,
    model: SLOW_IDENTITY_CODEX.model,
    transcript: slowIdentityCodexTranscript,
    identityGateFile: slowIdentityGate,
  });
  const slowIdentityViewer = await connectTerminal(
    harness.port,
    slowIdentityTerminal.id,
  );
  viewers.push(slowIdentityViewer);
  await slowIdentityViewer.settle(700, 10000);
  slowIdentityViewer.send("codex\r");
  await waitUntil(
    "temporarily identity-less live Codex launch",
    () => readSessionInvocations(SLOW_IDENTITY_CODEX.sessionId).length === 2,
  );

  const [resumedCodexViewer, savedSlowRecoveryViewer] = await Promise.all([
    connectTerminal(harness.port, codexTerminal.id),
    connectTerminal(harness.port, savedSlowIdentityTerminal.id),
  ]);
  viewers.push(resumedCodexViewer, savedSlowRecoveryViewer);
  const [waitingCodexRecovery, waitingSlowRecovery] = await Promise.all([
    waitForRecoveryState(
      harness,
      codexTerminal.id,
      (recovery) =>
        recovery?.sessionId === CODEX.sessionId &&
        recovery.state === "waiting" &&
        recovery.errorCode == null,
      "different saved Codex recovery to wait for the live identity",
    ),
    waitForRecoveryState(
      harness,
      savedSlowIdentityTerminal.id,
      (recovery) =>
        recovery?.sessionId === SLOW_IDENTITY_CODEX.sessionId &&
        recovery.state === "waiting" &&
        recovery.errorCode == null,
      "same saved Codex recovery to wait for the live identity",
    ),
  ]);
  await sleep(500);
  check(
    "an unresolved live Codex keeps every same-provider recovery dormant",
    Boolean(waitingCodexRecovery) &&
      Boolean(waitingSlowRecovery) &&
      readSessionInvocations(CODEX.sessionId).length === 1 &&
      readSessionInvocations(SLOW_IDENTITY_CODEX.sessionId).length === 2,
  );
  fsSync.writeFileSync(slowIdentityGate, "release\n");

  const delayedDuplicateRecovery = await waitForRecoveryState(
    harness,
    savedSlowIdentityTerminal.id,
    (recovery) =>
      recovery?.sessionId === SLOW_IDENTITY_CODEX.sessionId &&
      recovery.state === "blocked" &&
      recovery.errorCode === "duplicate-session",
    "same-UUID delayed recovery to become a proven duplicate",
  );
  check(
    "a delayed identity that resolves to the saved UUID stays fail-closed",
    Boolean(delayedDuplicateRecovery) &&
      readSessionInvocations(SLOW_IDENTITY_CODEX.sessionId).length === 2,
  );
  await waitUntil(
    "Codex reboot recovery launch",
    () => readSessionInvocations(CODEX.sessionId).length === 2,
  );
  const liveCodexRecovery = await waitForRecovery(
    harness,
    codexTerminal.id,
    CODEX,
    "live",
  );
  check(
    "viewing the rebooted Codex terminal resumes its tracked session once",
    Boolean(liveCodexRecovery) &&
      readSessionInvocations(CODEX.sessionId).length === 2,
  );
  check(
    "viewing Codex does not prematurely launch dormant Claude",
    readSessionInvocations(CLAUDE.sessionId).length === 1,
  );

  const resumedClaudeViewer = await connectTerminal(
    harness.port,
    claudeTerminal.id,
  );
  viewers.push(resumedClaudeViewer);
  await waitUntil(
    "Claude reboot recovery launch",
    () => readSessionInvocations(CLAUDE.sessionId).length === 2,
  );
  const liveClaudeRecovery = await waitForRecovery(
    harness,
    claudeTerminal.id,
    CLAUDE,
    "live",
  );
  check(
    "viewing the rebooted Claude terminal resumes its tracked session once",
    Boolean(liveClaudeRecovery) &&
      readSessionInvocations(CLAUDE.sessionId).length === 2,
  );
  check(
    "viewing Claude does not prematurely launch dormant Cursor",
    readSessionInvocations(CURSOR.sessionId).length === 1,
  );

  const resumedCursorViewer = await connectTerminal(
    harness.port,
    cursorTerminal.id,
  );
  viewers.push(resumedCursorViewer);
  await waitUntil(
    "Cursor reboot recovery launch",
    () => readSessionInvocations(CURSOR.sessionId).length === 2,
  );
  const liveCursorRecovery = await waitForRecovery(
    harness,
    cursorTerminal.id,
    CURSOR,
    "live",
  );
  check(
    "viewing the rebooted Cursor terminal resumes its tracked session once",
    Boolean(liveCursorRecovery) &&
      readSessionInvocations(CURSOR.sessionId).length === 2,
  );

  const resumedCodex = readSessionInvocations(CODEX.sessionId)[1];
  const resumedClaude = readSessionInvocations(CLAUDE.sessionId)[1];
  const resumedCursor = readSessionInvocations(CURSOR.sessionId)[1];
  check(
    "Codex resume argv restores session, model, effort, and yolo",
    resumedCodex?.source === "resume" &&
      resumedCodex.args.includes("resume") &&
      resumedCodex.args.includes(CODEX.sessionId) &&
      hasPair(resumedCodex.args, "--model", CODEX.model) &&
      hasPair(
        resumedCodex.args,
        "-c",
        `model_reasoning_effort=${JSON.stringify(CODEX.effort)}`,
      ) &&
      resumedCodex.args.includes(
        "--dangerously-bypass-approvals-and-sandbox",
      ),
    JSON.stringify(resumedCodex?.args),
  );
  check(
    "Claude resume argv restores session, model, effort, and dangerous permissions",
    resumedClaude?.source === "resume" &&
      hasPair(resumedClaude.args, "--resume", CLAUDE.sessionId) &&
      hasPair(resumedClaude.args, "--model", CLAUDE.model) &&
      hasPair(resumedClaude.args, "--effort", CLAUDE.effort) &&
      resumedClaude.args.includes("--dangerously-skip-permissions"),
    JSON.stringify(resumedClaude?.args),
  );
  check(
    "Cursor resume argv restores the conversation UUID with force/trust and no invented model",
    resumedCursor?.source === "resume" &&
      hasPair(resumedCursor.args, "--resume", CURSOR.sessionId) &&
      resumedCursor.args.includes("--force") &&
      resumedCursor.args.includes("--trust") &&
      !resumedCursor.args.includes("--model"),
    JSON.stringify(resumedCursor?.args),
  );

  const secondCodexViewer = await connectTerminal(
    harness.port,
    codexTerminal.id,
  );
  const secondClaudeViewer = await connectTerminal(
    harness.port,
    claudeTerminal.id,
  );
  const secondCursorViewer = await connectTerminal(
    harness.port,
    cursorTerminal.id,
  );
  viewers.push(secondCodexViewer, secondClaudeViewer, secondCursorViewer);
  await sleep(1000);
  check(
    "additional viewers never duplicate either reboot recovery launch",
    readSessionInvocations(CODEX.sessionId).length === 2 &&
      readSessionInvocations(CLAUDE.sessionId).length === 2 &&
      readSessionInvocations(CURSOR.sessionId).length === 2,
    `codex=${readSessionInvocations(CODEX.sessionId).length}, claude=${readSessionInvocations(CLAUDE.sessionId).length}, cursor=${readSessionInvocations(CURSOR.sessionId).length}`,
  );

  // A server restart resets the in-memory ownership map. Re-deriving the live
  // recovered Codex process must seed its claim before a second, dead terminal
  // carrying the same durable UUID is viewed.
  const duplicateTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  await harness.stop();
  await killTerminalHost(harness, duplicateTerminal);
  overwriteRegistryAgentResume(
    harness,
    codexTerminal.id,
    duplicateTerminal.id,
  );
  await harness.start();
  await sleep(1500);
  const duplicateViewer = await connectTerminal(
    harness.port,
    duplicateTerminal.id,
  );
  viewers.push(duplicateViewer);
  const duplicateRecovery = await waitForRecoveryState(
    harness,
    duplicateTerminal.id,
    (recovery) =>
      recovery?.sessionId === CODEX.sessionId &&
      recovery.state === "blocked" &&
      recovery.errorCode === "duplicate-session",
    "duplicate recovery to be blocked by the re-derived live owner",
  );
  await sleep(500);
  check(
    "a live recovered session reclaims its UUID across restart",
    Boolean(duplicateRecovery),
  );
  check(
    "a dormant duplicate UUID is blocked without launching another Codex",
    readSessionInvocations(CODEX.sessionId).length === 2,
    `launches=${readSessionInvocations(CODEX.sessionId).length}`,
  );
  duplicateViewer.close();
  await harness.deleteTerminal(duplicateTerminal.id);

  // The hosted shell can outlive the server. If its foreground agent exits in
  // that window, boot reconciliation must persist inactive state before a later
  // machine reboot kills the shell itself.
  const exitFile = path.join(outerRoot, "exit-agent-now");
  const exitedTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(exitedTerminal.id, {
    sessionId: EXITED_WHILE_DOWN.sessionId,
    model: EXITED_WHILE_DOWN.model,
    transcript: exitedTranscript,
    exitFile,
  });
  const exitedViewer = await connectTerminal(
    harness.port,
    exitedTerminal.id,
  );
  viewers.push(exitedViewer);
  await exitedViewer.settle(700, 10000);
  exitedViewer.send("claude\r");
  await waitUntil(
    "agent used by the server-down exit regression",
    () => readSessionInvocations(EXITED_WHILE_DOWN.sessionId).length === 1,
  );
  await waitForRecovery(
    harness,
    exitedTerminal.id,
    EXITED_WHILE_DOWN,
    "tracked",
  );
  const exitedPid =
    readSessionInvocations(EXITED_WHILE_DOWN.sessionId)[0].pid;
  exitedViewer.close();
  await harness.stop();
  fsSync.writeFileSync(exitFile, "exit\n");
  await waitUntil(
    "agent to return to zsh while the server is down",
    () => !pidAlive(exitedPid),
    8000,
  );
  await harness.start();
  const reconciledInactive = await waitForRecoveryState(
    harness,
    exitedTerminal.id,
    (recovery) =>
      recovery?.sessionId === EXITED_WHILE_DOWN.sessionId &&
      recovery.foregroundActive === false &&
      recovery.state === "inactive",
    "server-down agent exit to reconcile inactive",
  );
  check(
    "an agent that returned to zsh while the server was down is marked inactive",
    Boolean(reconciledInactive),
  );

  await harness.stop();
  await killTerminalHost(harness, exitedTerminal);
  await harness.start();
  const exitedAfterHostDeathViewer = await connectTerminal(
    harness.port,
    exitedTerminal.id,
  );
  viewers.push(exitedAfterHostDeathViewer);
  await sleep(1200);
  const exitedAfterHostDeath = await terminalById(
    harness,
    exitedTerminal.id,
  );
  check(
    "the later host death does not auto-resume the already-completed agent",
    readSessionInvocations(EXITED_WHILE_DOWN.sessionId).length === 1 &&
      exitedAfterHostDeath?.agentRecovery?.sessionId ===
        EXITED_WHILE_DOWN.sessionId &&
      exitedAfterHostDeath.agentRecovery.foregroundActive === false,
    `launches=${readSessionInvocations(EXITED_WHILE_DOWN.sessionId).length}, recovery=${JSON.stringify(exitedAfterHostDeath?.agentRecovery)}`,
  );
  exitedAfterHostDeathViewer.close();
  await harness.deleteTerminal(exitedTerminal.id);

  // A provider that answers `resume TARGET` with a different SessionStart UUID
  // must fail before replacing TARGET. The independently-held TARGET claim must
  // also be released so a subsequent legitimate owner can acquire it.
  const mismatchFile = path.join(outerRoot, "report-mismatched-session");
  const mismatchTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(mismatchTerminal.id, {
    sessionId: MISMATCH_TARGET.sessionId,
    model: MISMATCH_TARGET.model,
    transcript: mismatchTargetTranscript,
    mismatchFile,
    mismatchSessionId: MISMATCH_REPORTED_ID,
    mismatchTranscript: mismatchReportedTranscript,
  });
  const mismatchInitialViewer = await connectTerminal(
    harness.port,
    mismatchTerminal.id,
  );
  viewers.push(mismatchInitialViewer);
  await mismatchInitialViewer.settle(700, 10000);
  mismatchInitialViewer.send("codex\r");
  await waitUntil(
    "mismatch target initial launch",
    () => readSessionInvocations(MISMATCH_TARGET.sessionId).length === 1,
  );
  await waitForRecovery(
    harness,
    mismatchTerminal.id,
    MISMATCH_TARGET,
    "tracked",
  );
  mismatchInitialViewer.close();

  await harness.stop();
  await killTerminalHost(harness, mismatchTerminal);
  fsSync.writeFileSync(mismatchFile, "mismatch\n");
  await harness.start();
  const mismatchRecoveryViewer = await connectTerminal(
    harness.port,
    mismatchTerminal.id,
  );
  viewers.push(mismatchRecoveryViewer);
  await waitUntil(
    "mismatched recovery executable launch",
    () => readSessionInvocations(MISMATCH_TARGET.sessionId).length === 2,
  );
  const mismatchFailure = await waitForRecoveryState(
    harness,
    mismatchTerminal.id,
    (recovery) =>
      recovery?.sessionId === MISMATCH_TARGET.sessionId &&
      recovery.foregroundActive === false &&
      recovery.state === "failed" &&
      recovery.errorCode === "session-mismatch",
    "mismatched SessionStart to fail without replacing its target",
  );
  const mismatchedInvocation =
    readSessionInvocations(MISMATCH_TARGET.sessionId)[1];
  check(
    "a mismatched recovery SessionStart preserves the target UUID",
    Boolean(mismatchFailure) &&
      mismatchedInvocation?.reportedSessionId === MISMATCH_REPORTED_ID,
    JSON.stringify({
      recovery: mismatchFailure,
      reportedSessionId: mismatchedInvocation?.reportedSessionId,
    }),
  );
  const repeatedMismatch = await postAgentSignal(
    harness,
    mismatchTerminal.id,
    "codex-session-start",
    {
      hook_event_name: "SessionStart",
      session_id: MISMATCH_REPORTED_ID,
      transcript_path: mismatchReportedTranscript,
      cwd: os.homedir(),
      source: "resume",
      model: MISMATCH_TARGET.model,
    },
    mismatchedInvocation.invocationToken,
  );
  const afterRepeatedMismatch = await terminalById(
    harness,
    mismatchTerminal.id,
  );
  check(
    "a retired failed-recovery invocation cannot rebind on a delayed hook",
    repeatedMismatch.status === 202 &&
      afterRepeatedMismatch?.agentRecovery?.sessionId ===
        MISMATCH_TARGET.sessionId &&
      afterRepeatedMismatch.agentRecovery.foregroundActive === false &&
      afterRepeatedMismatch.agentRecovery.errorCode === "session-mismatch",
    JSON.stringify({
      status: repeatedMismatch.status,
      recovery: afterRepeatedMismatch?.agentRecovery,
    }),
  );

  const claimProbeTerminal = await harness.createTerminal({
    cols: 100,
    rows: 28,
  });
  writeControl(claimProbeTerminal.id, {
    sessionId: MISMATCH_TARGET.sessionId,
    model: MISMATCH_TARGET.model,
    transcript: mismatchTargetTranscript,
  });
  const claimProbeViewer = await connectTerminal(
    harness.port,
    claimProbeTerminal.id,
  );
  viewers.push(claimProbeViewer);
  await claimProbeViewer.settle(700, 10000);
  claimProbeViewer.send("codex\r");
  await waitUntil(
    "legitimate owner after mismatched recovery",
    () => readSessionInvocations(MISMATCH_TARGET.sessionId).length === 3,
  );
  const reacquiredTarget = await waitForRecovery(
    harness,
    claimProbeTerminal.id,
    MISMATCH_TARGET,
    "tracked",
  );
  check(
    "mismatched SessionStart neither replaces nor strands the target claim",
    Boolean(reacquiredTarget),
  );
  mismatchRecoveryViewer.close();
  claimProbeViewer.close();
  await harness.deleteTerminal(mismatchTerminal.id);
  await harness.deleteTerminal(claimProbeTerminal.id);

  // Phase 0 increment 0.11, end to end through server.js's recovery wiring:
  // every session above records bypassPermissions, so only these two reach the
  // unrecorded-mode fallback. A probe boot (probe-lib blanks the owner's flag)
  // resumes one in ask mode, its notice printed before the agent starts; a boot
  // with the owner's =1 resumes the other in bypass mode, with no notice. The
  // "assumed-ask" label is probe-agent-resume-lib's: the resumed agent's
  // SessionStart relabels the spec "hook".
  const UNRECORDED_NOTICE =
    "report-viewer: resumed in ask mode: the original permission mode was not recorded";
  const unrecordedTerminals = [];
  for (const unrecorded of [UNRECORDED_ASK, UNRECORDED_OWNER]) {
    const terminal = await harness.createTerminal({ cols: 100, rows: 28 });
    writeControl(terminal.id, {
      sessionId: unrecorded.sessionId,
      model: unrecorded.model,
      transcript: unrecordedTranscript(unrecorded),
      omitPermissionMode: true,
    });
    const viewer = await connectTerminal(harness.port, terminal.id);
    viewers.push(viewer);
    await viewer.settle(700, 10000);
    viewer.send("claude\r");
    await waitUntil(
      "unrecorded-mode Claude launch",
      () => readSessionInvocations(unrecorded.sessionId).length === 1,
    );
    await waitForRecovery(harness, terminal.id, unrecorded, "tracked");
    viewer.close();
    unrecordedTerminals.push(terminal);
  }
  const [askTerminal, ownerTerminal] = unrecordedTerminals;
  const unrecordedPids = [UNRECORDED_ASK, UNRECORDED_OWNER].map(
    (session) => readSessionInvocations(session.sessionId)[0].pid,
  );
  await harness.stop();
  for (const terminal of unrecordedTerminals) {
    await killTerminalHost(harness, terminal);
  }
  await waitUntil(
    "unrecorded-mode agents to die with their terminal hosts",
    () => unrecordedPids.every((pid) => !pidAlive(pid)),
    8000,
  );
  await harness.start();
  const askViewer = await connectTerminal(harness.port, askTerminal.id);
  viewers.push(askViewer);
  await waitUntil(
    "ask-mode recovery launch",
    () => readSessionInvocations(UNRECORDED_ASK.sessionId).length === 2,
  );
  const askRecovery = await waitForRecovery(
    harness,
    askTerminal.id,
    UNRECORDED_ASK,
    "live",
  );
  await askViewer.waitFor(/FAKE-claude-resume-READY/, 15000);
  const askResumed = readSessionInvocations(UNRECORDED_ASK.sessionId)[1];
  check(
    "an unrecorded Claude permission mode resumes in ask mode on a probe boot (no permission flag)",
    askResumed?.source === "resume" &&
      hasPair(askResumed.args, "--resume", UNRECORDED_ASK.sessionId) &&
      !askResumed.args.includes("--dangerously-skip-permissions") &&
      !askResumed.args.includes("--permission-mode") &&
      askRecovery?.permission === null,
    JSON.stringify({ args: askResumed?.args, recovery: askRecovery }),
  );
  const askNoticeAt = askViewer.bytes.indexOf(UNRECORDED_NOTICE);
  const askReadyAt = askViewer.bytes.indexOf("FAKE-claude-resume-READY");
  check(
    "its ask-mode notice prints before the resumed agent starts",
    askNoticeAt >= 0 && askReadyAt > askNoticeAt,
    JSON.stringify({
      askNoticeAt,
      askReadyAt,
      tail: askViewer.bytes.slice(-400),
    }),
  );
  askViewer.close();
  await harness.stop();
  // The owner's plist line, in its canonical spelling (config.js's loader resolves it).
  await harness.start({ SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO: "1" });
  const ownerViewer = await connectTerminal(harness.port, ownerTerminal.id);
  viewers.push(ownerViewer);
  await waitUntil(
    "owner-flag recovery launch",
    () => readSessionInvocations(UNRECORDED_OWNER.sessionId).length === 2,
  );
  await waitForRecovery(harness, ownerTerminal.id, UNRECORDED_OWNER, "live");
  await ownerViewer.waitFor(/FAKE-claude-resume-READY/, 15000);
  const ownerResumed = readSessionInvocations(UNRECORDED_OWNER.sessionId)[1];
  check(
    "with the owner's SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO=1 it resumes in bypass mode, with no notice",
    ownerResumed?.source === "resume" &&
      hasPair(ownerResumed.args, "--resume", UNRECORDED_OWNER.sessionId) &&
      ownerResumed.args.includes("--dangerously-skip-permissions") &&
      !ownerViewer.bytes.includes(UNRECORDED_NOTICE),
    JSON.stringify({
      args: ownerResumed?.args,
      tail: ownerViewer.bytes.slice(-400),
    }),
  );
} finally {
  for (const viewer of viewers) viewer.close();
  if (harness) await harness.shutdown();
  await killOuterProcesses();
  fsSync.rmSync(outerRoot, { recursive: true, force: true });
}

finish("probe-agent-resume");
