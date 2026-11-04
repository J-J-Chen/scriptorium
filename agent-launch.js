// A one-time, server-owned launch for an INTERACTIVE terminal agent. The
// terminal registry still stores only its normal trusted resume identity; the
// prompt lives in this private review directory. A hard-link claim is durable
// before the command is returned to zsh. An interrupted claim is never replayed.
//
// Two descriptor kinds:
//   version 1 (a Reviews launch): provider/model/effort, the server's
//     codexPermission ("bypass" | "sandbox"; absent = bypass) + the review
//     prompt, turned into argv here by buildAgentLaunchArgv;
//   version 2, kind "fork" (agent-fork.js): a fixed argv the server already
//     built with buildAgentResumeLaunch({fork}) — no prompt, no positional
//     text — re-validated at prepare AND at claim. An older helper accepts
//     only version 1 and refuses it (the rollback fence).
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CODEX_NATIVE_TARGETS, resolveNativeCodex } from "./agent-adapter-codex.js";
import { writeAtomicJson } from "./atomic-json.js";
import { rawEnv } from "./config/env.js";
import { shellQuote } from "./src/server/core/shell.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAUNCH_DEADLINE_MS = 15000;
// A fork's argv: 2-64 plain tokens, each under the ~914-byte single-argv
// element that gets an interpreter SIGKILLed on the owner's Mac (no fork
// argv carries text that long; this only fences a bad build).
const FORK_PROVIDERS = new Set(["claude", "codex"]);
const FORK_ARGV_MIN = 2;
const FORK_ARGV_MAX = 64;
const FORK_ARG_MAX_BYTES = 900;
// Descriptors and receipts this old are swept when the next fork prepares.
const FORK_SWEEP_AGE_MS = 60 * 60 * 1000;
const EFFORTS = {
  codex: new Set(["minimal", "low", "medium", "high", "xhigh", "ultra"]),
  claude: new Set(["low", "medium", "high", "xhigh", "max"]),
  cursor: new Set(["low", "medium", "high", "xhigh", "max"]),
};
// A Reviews launch's Codex permission, decided by the server
// (config.js REVIEWS_CODEX_BYPASS) and stored in the descriptor. A descriptor
// without it (an older server's) launches with bypass, as it always did.
const CODEX_PERMISSION_ARGV = {
  bypass: ["--dangerously-bypass-approvals-and-sandbox"],
  sandbox: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
};

export function validateAgentLaunchSettings(input = {}) {
  const provider = input.provider || "codex";
  if (!Object.hasOwn(EFFORTS, provider)) throw new Error("Unsupported review agent provider.");
  const model = input.model == null ? "" : input.model;
  const effort = input.effort == null ? "" : input.effort;
  if (typeof model !== "string" || (model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,199}$/.test(model))) {
    throw new Error("Use a plain model name for the review agent.");
  }
  if (typeof effort !== "string" || (effort && !EFFORTS[provider].has(effort))) {
    throw new Error(`Unsupported ${provider} review effort.`);
  }
  // Cursor expresses effort as a model suffix; it cannot set effort alone.
  if (provider === "cursor" && effort && !model) {
    throw new Error("Choose a Cursor model before setting review effort.");
  }
  const { codexPermission } = input;
  if (codexPermission !== undefined && !Object.hasOwn(CODEX_PERMISSION_ARGV, codexPermission)) {
    throw new Error("Unsupported Codex review permission.");
  }
  return { provider, model, effort, ...(codexPermission === undefined ? {} : { codexPermission }) };
}

function launchPath(directory, terminalId) {
  if (!UUID.test(terminalId || "")) throw new Error("Invalid review terminal ID.");
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw new Error("Review launch directory must be absolute.");
  }
  return path.join(directory, `${terminalId}.json`);
}

function readDescriptor(file) {
  const stat = fsSync.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) {
    throw new Error("Invalid review launch descriptor.");
  }
  return JSON.parse(fsSync.readFileSync(file, "utf8"));
}

export function readAgentLaunchStatus(directory, terminalId) {
  const file = launchPath(directory, terminalId);
  // The exclusive hard link is the receipt, even if its owner died before
  // unlinking the pending copy or before executing the provider.
  if (fsSync.existsSync(`${file}.claimed`)) return "claimed";
  if (!fsSync.existsSync(file)) return "missing";
  const launch = readDescriptor(file);
  return launch.ready ? "ready" : "prepared";
}

// -> the validated argv copy, or throws. The fork marker must be present:
// Claude `--resume … --fork-session`, Codex `fork` right after its root `-c`
// pairs. Anything else (another provider word, a `resume`, a stray token) is
// not a fork this kind may launch.
export function validateForkLaunchArgv(provider, argv) {
  if (!FORK_PROVIDERS.has(provider)) throw new Error("Unsupported agent for a fork.");
  if (!Array.isArray(argv) || argv.length < FORK_ARGV_MIN || argv.length > FORK_ARGV_MAX) {
    throw new Error("Invalid fork command.");
  }
  for (const arg of argv) {
    if (typeof arg !== "string" || !arg || /[\0\r\n]/.test(arg) || Buffer.byteLength(arg) >= FORK_ARG_MAX_BYTES) {
      throw new Error("Invalid fork command.");
    }
  }
  if (argv[0] !== provider) throw new Error("Invalid fork command.");
  if (provider === "claude") {
    if (!argv.includes("--resume") || !argv.includes("--fork-session")) throw new Error("Invalid fork command.");
  } else {
    let index = 1;
    while (argv[index] === "-c" && index + 1 < argv.length) index += 2;
    if (argv[index] !== "fork") throw new Error("Invalid fork command.");
  }
  return [...argv];
}

// Old descriptors and receipts (an abandoned prepare, the claimed snapshots)
// in a fork launch directory. Best effort: never fails a prepare.
function sweepStaleLaunches(directory, now = Date.now()) {
  let names = [];
  try { names = fsSync.readdirSync(directory); } catch { return; }
  for (const name of names) {
    if (!/\.json(?:\.claimed)?$/.test(name)) continue;
    const file = path.join(directory, name);
    try {
      const stat = fsSync.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs > FORK_SWEEP_AGE_MS) fsSync.unlinkSync(file);
    } catch { /* gone or unreadable: leave it */ }
  }
}

function prepareForkLaunch({ directory, terminalId, cwd, provider, argv, sourceSessionId }) {
  const file = launchPath(directory, terminalId);
  const validated = validateForkLaunchArgv(provider, argv);
  const source = typeof sourceSessionId === "string" && UUID.test(sourceSessionId)
    ? sourceSessionId.toLowerCase() : null;
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !fsSync.statSync(cwd).isDirectory()) {
    throw new Error("The fork's folder is unavailable.");
  }
  // Created on first use, never at module load (the restart preflight imports
  // this graph and forbids load-time writes).
  fsSync.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fsSync.chmodSync(directory, 0o700);
  sweepStaleLaunches(directory);
  if (readAgentLaunchStatus(directory, terminalId) !== "missing") {
    throw new Error("This fork launch has already been prepared.");
  }
  const realCwd = fsSync.realpathSync(cwd);
  writeAtomicJson(file, {
    version: 2, kind: "fork", terminalId, cwd: realCwd, provider, argv: validated,
    sourceSessionId: source, ready: false, createdAt: new Date().toISOString(),
    expiresAt: Date.now() + LAUNCH_DEADLINE_MS,
  }, { mode: 0o600 });
  return {
    file,
    env: {
      REPORT_VIEWER_AGENT_LAUNCH_FILE: file,
      REPORT_VIEWER_AGENT_LAUNCH_ID: terminalId,
      REPORT_VIEWER_AGENT_LAUNCH_CWD: realCwd,
      // The bare provider word: the rc's preexec then never reads the fork's
      // argv as a submitted turn (aiCommandStartsWork: no args, no work).
      REPORT_VIEWER_AGENT_LAUNCH_PROVIDER: provider,
      REPORT_VIEWER_AGENT_LAUNCH_NODE: process.execPath,
      REPORT_VIEWER_AGENT_LAUNCH_HELPER: fileURLToPath(import.meta.url),
    },
  };
}

export function prepareAgentLaunch({ directory, terminalId, cwd, prompt, kind, ...settings }) {
  if (kind === "fork") {
    return prepareForkLaunch({ directory, terminalId, cwd, ...settings });
  }
  if (kind != null) throw new Error("Unsupported agent launch kind.");
  const file = launchPath(directory, terminalId);
  const normalized = validateAgentLaunchSettings(settings);
  if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0") || Buffer.byteLength(prompt) > 32 * 1024) {
    throw new Error("Review prompt must contain 1–32768 bytes and no NUL characters.");
  }
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !fsSync.statSync(cwd).isDirectory()) {
    throw new Error("Review checkout is unavailable.");
  }
  fsSync.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fsSync.chmodSync(directory, 0o700);
  if (readAgentLaunchStatus(directory, terminalId) !== "missing") {
    throw new Error("This review launch has already been prepared; open its session or start a new review.");
  }
  writeAtomicJson(file, {
    version: 1, terminalId, cwd: fsSync.realpathSync(cwd), ...normalized,
    prompt, ready: false, createdAt: new Date().toISOString(),
    expiresAt: Date.now() + LAUNCH_DEADLINE_MS,
  }, { mode: 0o600 });
  return {
    file,
    env: {
      REPORT_VIEWER_AGENT_LAUNCH_FILE: file,
      REPORT_VIEWER_AGENT_LAUNCH_ID: terminalId,
      REPORT_VIEWER_AGENT_LAUNCH_CWD: fsSync.realpathSync(cwd),
      REPORT_VIEWER_AGENT_LAUNCH_PROVIDER: normalized.provider === "cursor" ? "agent" : normalized.provider,
      REPORT_VIEWER_AGENT_LAUNCH_NODE: process.execPath,
      REPORT_VIEWER_AGENT_LAUNCH_HELPER: fileURLToPath(import.meta.url),
    },
  };
}

const isForkDescriptor = (launch) => launch?.version === 2 && launch.kind === "fork";

export function readyAgentLaunch(file) {
  const launch = readDescriptor(file);
  if (fsSync.existsSync(`${file}.claimed`)) {
    throw new Error(isForkDescriptor(launch) ? "The fork launch was already claimed." : "Review launch was already claimed.");
  }
  assertLaunchUnexpired(launch);
  writeAtomicJson(file, { ...launch, ready: true }, { mode: 0o600 });
}

function assertLaunchUnexpired(launch) {
  if (!Number.isFinite(launch.expiresAt) || launch.expiresAt <= Date.now()) {
    throw new Error(isForkDescriptor(launch)
      ? "The fork launch expired before starting; fork again."
      : "Review launch expired before starting; start a new review.");
  }
}

export function buildAgentLaunchArgv(input) {
  const { provider, model, effort, codexPermission = "bypass" } = validateAgentLaunchSettings(input);
  const argv = [provider === "cursor" ? "agent" : provider];
  // Codex's permission comes only from the descriptor, never this helper's
  // env (the shell that claims it inherits no REPORT_VIEWER_* flags).
  if (provider === "codex") argv.push(...CODEX_PERMISSION_ARGV[codexPermission]);
  if (model) argv.push("--model", provider === "cursor" && effort ? `${model}[effort=${effort}]` : model);
  if (effort && provider === "codex") argv.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
  if (effort && provider === "claude") argv.push("--effort", effort);
  // The positional argument is literal data; shellJoin below quotes every
  // token, including newlines, apostrophes, dollar signs and backticks.
  argv.push("--", input.prompt);
  return argv;
}

function shellJoin(argv) {
  return argv.map(shellQuote).join(" ");
}

// A Codex launch runs the native binary the npm launcher would spawn, with the
// env it would give it (resolveNativeCodex, agent-adapter-codex.js): endpoint
// security SIGKILLs an interpreter whose argv holds a long review prompt.
// Re-exported with its target table for this module's callers.
export { CODEX_NATIVE_TARGETS, resolveNativeCodex };

function agentLaunchCommand(launch, env) {
  const fork = isForkDescriptor(launch);
  const command = shellJoin(fork ? validateForkLaunchArgv(launch.provider, launch.argv) : buildAgentLaunchArgv(launch));
  const provider = fork ? launch.provider : validateAgentLaunchSettings(launch).provider;
  const native = provider === "codex"
    ? resolveNativeCodex(env.REPORT_VIEWER_REAL_CODEX)
    : null;
  if (!native) return command;
  // The shim's `codex` function still adds the hook config; zsh exports a
  // function call's prefix assignments for that call only.
  const assignments = { ...native.env, REPORT_VIEWER_REAL_CODEX: native.binary };
  return [...Object.entries(assignments).map(([name, value]) => `${name}=${shellJoin([value])}`), command].join(" ");
}

// The pane's one stderr line before a fork's command runs (the rc captures
// only stdout). Fixed text plus the source id's first 8 hex digits: nothing a
// transcript or a user wrote reaches the terminal here.
function forkNotice(launch) {
  const name = launch.provider === "claude" ? "Claude" : "Codex";
  const source = typeof launch.sourceSessionId === "string" && UUID.test(launch.sourceSessionId)
    ? ` ${launch.sourceSessionId.slice(0, 8).toLowerCase()}` : "";
  return `report-viewer: forking ${name} session${source}...\n`;
}

// -> { command, notice } once, or null (not ready yet / already claimed).
// `env` defaults to the --claim helper's own env as launched (rawEnv): the
// shell's, with its exported REPORT_VIEWER_REAL_CODEX.
function claimLaunch(file, terminalId, cwd = process.cwd(), env = rawEnv()) {
  if (!UUID.test(terminalId || "") || path.basename(file) !== `${terminalId}.json`) {
    throw new Error("Agent launch identity did not match.");
  }
  if (fsSync.existsSync(`${file}.claimed`)) return null;
  let launch;
  try { launch = readDescriptor(file); }
  catch (error) {
    if (error.code === "ENOENT" && fsSync.existsSync(`${file}.claimed`)) return null;
    throw error;
  }
  const fork = isForkDescriptor(launch);
  if ((launch.version !== 1 && !fork) || launch.terminalId !== terminalId || launch.cwd !== fsSync.realpathSync(cwd)) {
    throw new Error(fork ? "The fork launch's folder or identity did not match." : "Review launch checkout or identity did not match.");
  }
  assertLaunchUnexpired(launch);
  if (!launch.ready) return null;
  if (!fork && (typeof launch.prompt !== "string" || launch.prompt.includes("\0"))) throw new Error("Invalid review prompt.");
  const command = agentLaunchCommand(launch, env);
  try {
    // link() never replaces an existing receipt: two shells cannot claim the
    // same launch. The private inode also retains the original launch snapshot.
    fsSync.linkSync(file, `${file}.claimed`);
  } catch (error) {
    if (error.code === "EEXIST" || (error.code === "ENOENT" && fsSync.existsSync(`${file}.claimed`))) return null;
    throw error;
  }
  fsSync.unlinkSync(file);
  return { command, notice: fork ? forkNotice(launch) : "" };
}

export function claimAgentLaunch(file, terminalId, cwd = process.cwd(), env = rawEnv()) {
  return claimLaunch(file, terminalId, cwd, env)?.command ?? null;
}

async function claimWhenReady(file, terminalId) {
  const deadline = Date.now() + LAUNCH_DEADLINE_MS;
  for (;;) {
    if (fsSync.existsSync(`${file}.claimed`)) return;
    if (Date.now() >= deadline) throw new Error("The agent launch was not committed; start it again.");
    const claimed = claimLaunch(file, terminalId);
    if (claimed) {
      if (claimed.notice) process.stderr.write(claimed.notice);
      process.stdout.write(claimed.command);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "--claim" || process.argv.length !== 5) {
    process.stderr.write("Invalid review launch invocation.\n");
    process.exitCode = 1;
  } else {
    claimWhenReady(process.argv[3], process.argv[4]).catch((error) => {
      process.stderr.write(`report-viewer: ${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
