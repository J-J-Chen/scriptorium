// One-time automatic interactive launches. Only fake providers run, in private
// state dirs; the real ptyhost terminal host is exercised without a live server.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CODEX_NATIVE_TARGETS, buildAgentLaunchArgv, claimAgentLaunch, prepareAgentLaunch,
  readAgentLaunchStatus, readyAgentLaunch, resolveNativeCodex, validateAgentLaunchSettings,
  validateForkLaunchArgv,
} from "../agent-launch.js";
import { DEFAULT_PR_REVIEW_PROMPT } from "../plugins/pr-reviews/server/pr-review-store.js";
import { check, finish, sleep } from "./probe-lib.mjs";

const self = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(self), "..");

function throws(fn) {
  try { fn(); return false; } catch { return true; }
}

// An npm-global Codex install: `<prefix>/bin/codex` → the package's node
// launcher, which spawns the platform package's native binary. Returns the
// launcher symlink, the package root and the native binary path.
function npmCodexLayout(dir, { launcherText, nativeText, hoisted = true }) {
  const target = CODEX_NATIVE_TARGETS[`${process.platform}-${process.arch}`];
  const root = path.join(dir, "lib", "node_modules", "@openai", "codex");
  const write = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  write(path.join(root, "package.json"), JSON.stringify({ name: "@openai/codex", type: "module" }));
  write(path.join(root, "bin", "codex.js"), launcherText, 0o755);
  const platformRoot = hoisted
    ? path.join(root, "node_modules", "@openai", `codex-${process.platform}-${process.arch}`)
    : root;
  if (hoisted) write(path.join(platformRoot, "package.json"), JSON.stringify({ name: `@openai/codex-${process.platform}-${process.arch}` }));
  const native = path.join(platformRoot, "vendor", target, "bin", "codex");
  write(native, nativeText, 0o755);
  const launcher = path.join(dir, "bin", "codex");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.symlinkSync(path.join("..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"), launcher);
  return { launcher, root: fs.realpathSync(root), native: fs.realpathSync(native) };
}

async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for fake interactive agent.");
}

async function hostWorker() {
  const root = process.env.RV_LAUNCH_FIXTURE_DIR;
  const config = await import("../config.js");
  const { createTerminalHost } = await import("../terminal-host.js");
  const { createTerminalRegistry, terminalShellIntegration } = await import("../terminal-registry.js");
  const { writeAtomicJson, quarantineCorruptFile } = await import("../atomic-json.js");
  const { renderViewerBinFiles, viewerPaths } = await import("../viewer-bin.js");
  const files = renderViewerBinFiles({ paths: viewerPaths(config.VIEWER_BIN_DIR, {
    nodeExecPath: process.execPath, realAgent: config.REAL_AGENT_PATH,
  }) });
  for (const [rel, entry] of files) {
    const dest = path.join(config.VIEWER_BIN_DIR, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.text, { mode: entry.mode });
  }
  const registry = createTerminalRegistry({
    registryPath: config.TERMINAL_REGISTRY_PATH, writeAtomicJson, quarantineCorruptFile,
  });
  const host = createTerminalHost({
    registry, existingDirOr: (cwd, fallback) => fs.existsSync(cwd) ? cwd : fallback,
    assertPathAllowed: (cwd) => {
      const resolved = path.resolve(cwd);
      if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error("Outside fixture roots.");
      return resolved;
    },
    isShuttingDown: () => false,
  });
  const output = new Map();
  host.setHooks({
    agentRecoverySpawnEnv: () => ({}),
    processTerminalData: (session, data) => output.set(session.id, (output.get(session.id) || "") + data),
    latestAgentStateFromMarkerText: () => null,
    clearAiFinishTimer() {}, clearPendingAgentDone() {}, clearAgentNotifyTimer() {},
    updateSleepInhibitor() {}, onSessionClosed() {}, settleActivityOnSessionExit() {},
    consumePendingAgentDoneOnProviderExit: () => false,
    rederiveRestoredAgentSessions: async () => {}, resumePersistedAgentDoneConfirmation() {},
    releaseAgentResumeClaim() {}, markAgentForegroundExited() {},
  });
  const directory = path.join(root, "launches");
  const cwd = path.join(root, "checkout");
  fs.mkdirSync(cwd);
  const readRecord = (id) => {
    try { return JSON.parse(fs.readFileSync(path.join(root, `${id}.json`), "utf8")); }
    catch { return null; }
  };
  const prompt = "Please review this pr: https://github.com/example/repo/pull/7\nJust review for now, dont post anything yet";
  // The shells (phase 3 increment 3.24): this worker runs with SHELL=/bin/bash.
  // A plain terminal keeps it ("unsupported" integration); an agent launch
  // runs this boot's zsh (caps), or with none fails 409 zsh-missing before
  // anything is written.
  const agentZsh = config.CAPS.tool("zsh").path;
  if (process.env.RV_LAUNCH_EXPECT_NO_ZSH === "1") {
    try {
      const id = randomUUID();
      let error = null;
      try {
        await host.createTerminalSession({ id, cwd, initialAgentLaunch: { directory, provider: "claude", prompt } });
      } catch (caught) { error = caught; }
      assert.equal(error?.code, "zsh-missing", `no zsh: ${error?.message || "the launch spawned"}`);
      assert.equal(error.status, 409);
      assert.ok(!registry.terminals.has(id) && !fs.existsSync(path.join(config.TERMINAL_TRANSCRIPT_DIR, `${id}.log`)),
        "no zsh: nothing registered, no transcript");
      assert.ok(!fs.existsSync(directory) || fs.readdirSync(directory).length === 0, "no zsh: no launch descriptor written");
      const plain = await host.createTerminalSession({ cwd });
      assert.equal(plain.shell, "/bin/bash", "no zsh: a plain terminal still spawns its $SHELL");
      assert.deepEqual(terminalShellIntegration(plain), { shell: "bash", state: "unsupported" });
      await host.closeTerminalSession(plain.id);
      console.log(`ptyhost: no zsh: 409 zsh-missing for the launch, a plain bash terminal still spawns`);
    } finally {
      for (const id of registry.terminals.keys()) await host.closeTerminalSession(id);
      registry.stop();
    }
    return;
  }
  try {
    assert.ok(agentZsh && path.basename(agentZsh) === "zsh", `this machine's zsh: ${agentZsh}`);
    const plain = await host.createTerminalSession({ cwd });
    assert.equal(plain.shell, "/bin/bash", "a plain terminal runs $SHELL");
    assert.deepEqual(terminalShellIntegration(plain), { shell: "bash", state: "unsupported" });
    await host.closeTerminalSession(plain.id);
    let rejected = false;
    try {
      await host.createTerminalSession({ cwd: path.join(root, "absent"), initialAgentLaunch: { directory, prompt } });
    } catch { rejected = true; }
    assert.ok(rejected, "missing review checkout must reject instead of HOME fallback");
    // An older server's Codex descriptor (no codexPermission: bypass), then the
    // server's sandbox default for every provider (only Codex reads it).
    const SANDBOX_ARGV = ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"];
    for (const [provider, codexPermission] of [["codex", undefined], ["codex", "sandbox"], ["claude", "sandbox"], ["cursor", "sandbox"]]) {
      const id = randomUUID();
      const session = await host.createTerminalSession({
        id, cwd, initialAgentLaunch: { directory, provider, model: "fixture-model", effort: "high", codexPermission, prompt },
      });
      assert.equal(session.shell, agentZsh, "an agent launch runs zsh, never $SHELL");
      assert.equal(terminalShellIntegration(session).shell, "zsh");
      await waitFor(() => readRecord(id));
      const record = readRecord(id);
      assert.equal(record.argv.at(-1), prompt, "exact user prompt reaches the interactive provider");
      assert.ok(record.argv.includes("--model"));
      assert.ok(record.argv.includes(provider === "cursor" ? "fixture-model[effort=high]" : "fixture-model"));
      const bypassIndex = record.argv.indexOf("--dangerously-bypass-approvals-and-sandbox");
      const sandboxIndex = record.argv.indexOf("--sandbox");
      const bypass = provider === "codex" && codexPermission !== "sandbox";
      assert.equal(bypassIndex >= 0, bypass, "only a bypass Codex launch has full access and no approval prompts");
      assert.equal(sandboxIndex >= 0, provider === "codex" && !bypass, "only a sandboxed Codex launch gets the sandbox");
      if (provider === "codex") {
        const permissionIndex = bypass ? bypassIndex : sandboxIndex;
        assert.ok(permissionIndex < record.argv.indexOf("--"), "the normal Codex shim forwards the permission option before the prompt");
        if (bypass) assert.equal(record.argv.filter((arg) => arg === "--dangerously-bypass-approvals-and-sandbox").length, 1);
        else assert.deepEqual(record.argv.slice(sandboxIndex, sandboxIndex + SANDBOX_ARGV.length), SANDBOX_ARGV, "workspace-write with on-request approvals");
        assert.equal(record.argv.filter((arg) => arg.startsWith("model_reasoning_effort=")).at(-1), 'model_reasoning_effort="high"');
      }
      if (provider === "codex") {
        assert.equal(record.managedRoot, process.env.RV_LAUNCH_CODEX_ROOT, "the native binary gets the npm launcher's package root");
        assert.ok(!fs.existsSync(path.join(root, "launcher-ran")), "the launch never runs the node launcher");
      }
      assert.equal(record.cwd, fs.realpathSync(cwd));
      assert.match(record.invocationToken, /^rv_/);
      assert.equal(record.initialLaunchEnv, null, "one-shot environment does not leak into agent children");
      assert.equal(readAgentLaunchStatus(directory, id), "claimed");
      assert.equal(session.initialAgentLaunchEnv, undefined);
      const registryText = fs.readFileSync(config.TERMINAL_REGISTRY_PATH, "utf8");
      assert.ok(!registryText.includes("Please review this pr"), "registry must not contain the prompt");
      assert.ok(provider === "codex" ? record.argv.some((arg) => arg.startsWith("hooks.SessionStart="))
        : record.argv.includes(provider === "claude" ? "--settings" : "--plugin-dir"), "normal provider hooks are installed");
      session.ptyProcess.write("Why this concern?\r");
      await waitFor(() => readRecord(id)?.input.includes("Why this concern?"));
      // Reattach a viewer/server host without executing the initial prompt again.
      session.ptyProcess.kill();
      host.attachTerminalPty(session);
      await sleep(350);
      session.ptyProcess.write("What about the edge case?\r");
      await waitFor(() => readRecord(id)?.input.includes("edge case"));
      assert.equal(readRecord(id).starts, 1);
      let duplicateRejected = false;
      try {
        await host.createTerminalSession({ id, cwd, initialAgentLaunch: { directory, provider, prompt } });
      } catch { duplicateRejected = true; }
      assert.ok(duplicateRejected);
      await host.closeTerminalSession(id);
    }
    // Version-2 fork launches: the server-built argv reaches the provider
    // verbatim through the same shim functions (hooks added), once, with the
    // pane's one notice line and nothing of it in the registry.
    const SRC = "f0f0f0f0-1111-4222-8333-444455556666";
    const NEW = "f1f1f1f1-7777-4888-9999-aaaabbbbcccc";
    const forkArgv = {
      claude: ["claude", "--resume", SRC, "--fork-session", "--session-id", NEW, "--model", "claude-opus-4-8",
        "--effort", "high", "--permission-mode", "acceptEdits"],
      codex: ["codex", "-c", 'model_reasoning_effort="low"', "-c", 'model_provider="openai"', "fork", "--model",
        "gpt-6-astra", "-C", fs.realpathSync(cwd), "--dangerously-bypass-approvals-and-sandbox", "--no-daemon", SRC],
    };
    const forkDirectory = path.join(root, "fork-launches");
    for (const provider of ["claude", "codex"]) {
      const id = randomUUID();
      const session = await host.createTerminalSession({
        id, cwd, initialAgentLaunch: { kind: "fork", directory: forkDirectory, provider, argv: forkArgv[provider], sourceSessionId: SRC },
      });
      await waitFor(() => readRecord(id));
      const record = readRecord(id);
      const tail = forkArgv[provider].slice(1);
      if (provider === "claude") {
        assert.deepEqual(record.argv.slice(record.argv.indexOf("--resume")), tail, "the fork argv reaches Claude verbatim");
        assert.ok(record.argv.indexOf("--settings") === 0, "the Claude shim still adds its hook settings");
      } else {
        const forkAt = record.argv.indexOf("fork");
        assert.deepEqual(record.argv.slice(record.argv.length - tail.length), tail, "the fork argv reaches Codex verbatim, SRC last");
        assert.ok(record.argv.slice(0, forkAt).some((arg) => arg.startsWith("hooks.SessionStart=")), "the Codex hooks ride at the root, before `fork`");
        assert.equal(record.managedRoot, process.env.RV_LAUNCH_CODEX_ROOT, "a fork also skips the node launcher");
      }
      assert.equal(record.cwd, fs.realpathSync(cwd));
      assert.match(record.invocationToken, /^rv_/);
      assert.equal(record.initialLaunchEnv, null);
      await waitFor(() => (output.get(id) || "").includes(`report-viewer: forking ${provider === "claude" ? "Claude" : "Codex"} session f0f0f0f0...`));
      assert.equal(readAgentLaunchStatus(forkDirectory, id), "claimed");
      const registryText = fs.readFileSync(config.TERMINAL_REGISTRY_PATH, "utf8");
      assert.ok(!registryText.includes("--fork-session") && !registryText.includes("--no-daemon"), "registry holds no fork argv");
      session.ptyProcess.kill();
      host.attachTerminalPty(session);
      await sleep(350);
      session.ptyProcess.write("next question\r");
      await waitFor(() => readRecord(id)?.input.includes("next question"));
      assert.equal(readRecord(id).starts, 1, "a reattach never replays the fork");
      await host.closeTerminalSession(id);
    }
    console.log(`ptyhost: fake interactive providers (Codex bypass and sandbox), followups, reattach, duplicate guard, fork launches and the zsh/$SHELL split passed`);
  } finally {
    for (const id of registry.terminals.keys()) await host.closeTerminalSession(id);
    registry.stop();
  }
}

if (process.argv.includes("--host-worker")) {
  await hostWorker();
  process.exit(0);
}

// macOS Unix socket paths are bounded to 104 bytes; keep the host fixture short.
const root = fs.mkdtempSync("/tmp/rv-agent-launch-");
try {
  check("blank settings inherit normal Codex defaults", JSON.stringify(validateAgentLaunchSettings({})) === JSON.stringify({ provider: "codex", model: "", effort: "" }));
  check("invalid provider/model/effort rejected", [
    { provider: "sh" }, { model: "--config" }, { model: "model;touch /tmp/no" },
    { provider: "codex", effort: "max" }, { provider: "claude", effort: "ultra" },
    { provider: "cursor", effort: "high" },
  ].every((settings) => throws(() => validateAgentLaunchSettings(settings))));
  // Codex's permission (phase 0 increment 0.10) comes only from the
  // descriptor: the server writes bypass or sandbox, and a descriptor without
  // the field (an older server's) launches with bypass, as it always did.
  const BYPASS_ARGV = ["codex", "--dangerously-bypass-approvals-and-sandbox", "--", "review"];
  check("a descriptor without codexPermission launches Codex with full access and no approvals, as before",
    JSON.stringify(buildAgentLaunchArgv({ prompt: "review" })) === JSON.stringify(BYPASS_ARGV));
  check("codexPermission bypass gives the same argv",
    JSON.stringify(buildAgentLaunchArgv({ codexPermission: "bypass", prompt: "review" })) === JSON.stringify(BYPASS_ARGV));
  check("codexPermission sandbox gives workspace-write with on-request approvals and no bypass",
    JSON.stringify(buildAgentLaunchArgv({ codexPermission: "sandbox", prompt: "review" })) === JSON.stringify([
      "codex", "--sandbox", "workspace-write", "--ask-for-approval", "on-request", "--", "review",
    ]));
  check("a valid codexPermission is kept; an absent one stays absent",
    validateAgentLaunchSettings({ codexPermission: "sandbox" }).codexPermission === "sandbox" &&
      !Object.hasOwn(validateAgentLaunchSettings({ provider: "claude" }), "codexPermission"));
  check("any other codexPermission is rejected", ["yolo", "full", "", null, true, 1, "toString", "__proto__"]
    .every((codexPermission) => throws(() => validateAgentLaunchSettings({ codexPermission }))));
  check("other interactive providers retain their normal permission defaults", ["claude", "cursor"].every((provider) =>
    [undefined, "bypass", "sandbox"].every((codexPermission) => {
      const argv = buildAgentLaunchArgv({ provider, codexPermission, prompt: "review" });
      return argv.length === 3 && argv[1] === "--" && argv[2] === "review";
    })));
  const directory = path.join(root, "unit-launches");
  const id = randomUUID();
  const prompt = "Literal 'quote' \n $(touch SHOULD_NOT_EXIST) `touch ALSO_NOT` $HOME; --config";
  const launch = prepareAgentLaunch({ directory, terminalId: id, cwd: root, provider: "codex", prompt });
  check("private launch descriptor remains unclaimable until terminal commit", readAgentLaunchStatus(directory, id) === "prepared" && claimAgentLaunch(launch.file, id, root) === null && (fs.statSync(launch.file).mode & 0o777) === 0o600 && (fs.statSync(directory).mode & 0o777) === 0o700);
  readyAgentLaunch(launch.file);
  check("identity and cwd fences apply before claim", throws(() => claimAgentLaunch(launch.file, randomUUID(), root)) && throws(() => claimAgentLaunch(launch.file, id, repo)));
  const command = claimAgentLaunch(launch.file, id, root, {});
  const roundTrip = execFileSync("/bin/zsh", ["-f", "-c", 'codex() { printf "%s" "${argv[-1]}"; }; eval "$1"', "fixture", command], { cwd: root, encoding: "utf8" });
  check("quoted prompt remains byte-exact shell data", roundTrip === prompt && !fs.existsSync(path.join(root, "SHOULD_NOT_EXIST")) && !fs.existsSync(path.join(root, "ALSO_NOT")));

  // Native Codex resolution: a long prompt must never ride a node process's argv.
  const supported = Boolean(CODEX_NATIVE_TARGETS[`${process.platform}-${process.arch}`]);
  check("this platform has a native Codex target", supported);
  if (supported) {
    const shText = '#!/bin/sh\nexit 0\n';
    const hoisted = npmCodexLayout(path.join(root, "npm-hoisted"), { launcherText: shText, nativeText: shText });
    const vendored = npmCodexLayout(path.join(root, "npm-vendored"), { launcherText: shText, nativeText: shText, hoisted: false });
    const found = resolveNativeCodex(hoisted.launcher);
    check("npm launcher resolves to the platform package's native binary with the launcher's env",
      found?.binary === hoisted.native && found.env.CODEX_MANAGED_PACKAGE_ROOT === hoisted.root &&
      found.env.CODEX_MANAGED_BY_NPM === "1" && Object.keys(found.env).length === 2, JSON.stringify(found));
    check("without a platform package the launcher's own vendor dir is used", resolveNativeCodex(vendored.launcher)?.binary === vendored.native);
    const pnpmDir = path.join(root, "pnpm", ".pnpm", "@openai+codex@1", "node_modules", "@openai");
    fs.mkdirSync(pnpmDir, { recursive: true });
    fs.cpSync(path.join(root, "npm-hoisted", "lib", "node_modules", "@openai", "codex"), path.join(pnpmDir, "codex"), { recursive: true });
    const missing = npmCodexLayout(path.join(root, "npm-missing"), { launcherText: shText, nativeText: shText });
    fs.rmSync(missing.native);
    const unexecutable = npmCodexLayout(path.join(root, "npm-unexecutable"), { launcherText: shText, nativeText: shText });
    fs.chmodSync(unexecutable.native, 0o644);
    const otherPackage = npmCodexLayout(path.join(root, "npm-other"), { launcherText: shText, nativeText: shText });
    fs.writeFileSync(path.join(otherPackage.root, "package.json"), JSON.stringify({ name: "not-codex" }));
    check("anything not provably the npm launcher keeps the configured binary", [
      hoisted.native, path.join(root, "absent-codex"), "relative/codex", "", undefined,
      path.join(pnpmDir, "codex", "bin", "codex.js"), missing.launcher, unexecutable.launcher, otherPackage.launcher,
    ].every((launcher) => resolveNativeCodex(launcher) === null) &&
      resolveNativeCodex(hoisted.launcher, { platform: "win32", arch: "x64" }) === null);

    // End to end through zsh: the review's own default prompt plus every quoting
    // hazard, ~4KB (node is SIGKILLed past ~914 bytes on the owner's Mac). The
    // native fake is sh, the launcher fake leaves a marker if anything runs it.
    const long = `${DEFAULT_PR_REVIEW_PROMPT}\n${prompt}\n${"x".repeat(2800)}`;
    const shell = npmCodexLayout(path.join(root, "npm-shell"), {
      launcherText: `#!/bin/sh\ntouch '${path.join(root, "npm-shell", "launcher-ran")}'\nexit 1\n`,
      nativeText: '#!/bin/sh\nfor last; do :; done\nprintf "%s|%s|%s" "$CODEX_MANAGED_BY_NPM" "$CODEX_MANAGED_PACKAGE_ROOT" "$last"\n',
    });
    const longId = randomUUID();
    const longLaunch = prepareAgentLaunch({ directory, terminalId: longId, cwd: root, provider: "codex", prompt: long });
    readyAgentLaunch(longLaunch.file);
    const longCommand = claimAgentLaunch(longLaunch.file, longId, root, { REPORT_VIEWER_REAL_CODEX: shell.launcher });
    const delivered = execFileSync("/bin/zsh", ["-f", "-c",
      'REPORT_VIEWER_REAL_CODEX="$2"; codex() { command "$REPORT_VIEWER_REAL_CODEX" "$@"; }; eval "$1"; printf "|%s" "$REPORT_VIEWER_REAL_CODEX"',
      "fixture", longCommand, shell.launcher], { cwd: root, encoding: "utf8" });
    check("a long review prompt reaches the native binary byte-exact through the shim's codex function",
      delivered === `1|${shell.root}|${long}|${shell.launcher}` && Buffer.byteLength(long) > 4000 &&
      !fs.existsSync(path.join(root, "npm-shell", "launcher-ran")) && !fs.existsSync(path.join(root, "SHOULD_NOT_EXIST")),
      delivered.slice(0, 200));
    const claudeId = randomUUID();
    const claudeLaunch = prepareAgentLaunch({ directory, terminalId: claudeId, cwd: root, provider: "claude", prompt });
    readyAgentLaunch(claudeLaunch.file);
    check("only a Codex launch is redirected", !claimAgentLaunch(claudeLaunch.file, claudeId, root, { REPORT_VIEWER_REAL_CODEX: shell.launcher }).includes("REPORT_VIEWER_REAL_CODEX="));
  }
  check("durable receipt prevents replay and reserved-ID reuse", readAgentLaunchStatus(directory, id) === "claimed" && claimAgentLaunch(launch.file, id, root) === null && throws(() => prepareAgentLaunch({ directory, terminalId: id, cwd: root, prompt })));
  // --- version 2 (kind "fork") -------------------------------------------------
  const SRC = "f0f0f0f0-1111-4222-8333-444455556666";
  const claudeFork = ["claude", "--resume", SRC, "--fork-session", "--session-id", "f1f1f1f1-7777-4888-9999-aaaabbbbcccc",
    "--model", "claude-opus-4-8", "--effort", "high", "--dangerously-skip-permissions"];
  const codexFork = ["codex", "-c", 'model_reasoning_effort="low"', "fork", "--model", "gpt-6-astra", "--no-daemon", SRC];
  check("fork argv: a Claude --fork-session and a Codex `fork` after root -c are accepted",
    JSON.stringify(validateForkLaunchArgv("claude", claudeFork)) === JSON.stringify(claudeFork) &&
    JSON.stringify(validateForkLaunchArgv("codex", codexFork)) === JSON.stringify(codexFork));
  check("fork argv: rejected shapes", [
    ["claude", ["codex", ...claudeFork.slice(1)]], // argv[0] is not the provider
    ["claude", claudeFork.filter((arg) => arg !== "--fork-session")], // no fork marker
    ["codex", codexFork.map((arg) => (arg === "fork" ? "resume" : arg))],
    ["codex", ["codex", "-c", "x=1", "--model", "m", "fork", SRC]], // `fork` not right after the root -c pairs
    ["claude", [...claudeFork, "x".repeat(900)]], // one element of 900 bytes
    ["claude", [...claudeFork, "a\0b"]],
    ["claude", [...claudeFork, "line\nbreak"]],
    ["claude", [...claudeFork, ...Array.from({ length: 60 }, () => "--verbose")]], // more than 64
    ["claude", ["claude"]],
    ["claude", [...claudeFork, 7]],
    ["cursor", ["agent", "--resume", SRC]],
    ["sh", ["sh", "-c", "true"]],
  ].every(([provider, argv]) => throws(() => validateForkLaunchArgv(provider, argv))));
  const forkDirectory = path.join(root, "fork-launches");
  fs.mkdirSync(forkDirectory, { recursive: true, mode: 0o700 });
  const staleDescriptor = path.join(forkDirectory, `${randomUUID()}.json`);
  const staleReceipt = path.join(forkDirectory, `${randomUUID()}.json.claimed`);
  const freshReceipt = path.join(forkDirectory, `${randomUUID()}.json.claimed`);
  for (const file of [staleDescriptor, staleReceipt, freshReceipt]) fs.writeFileSync(file, "{}", { mode: 0o600 });
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(staleDescriptor, twoHoursAgo, twoHoursAgo);
  fs.utimesSync(staleReceipt, twoHoursAgo, twoHoursAgo);
  const forkId = randomUUID();
  const forkLaunch = prepareAgentLaunch({ directory: forkDirectory, terminalId: forkId, cwd: root, kind: "fork", provider: "claude", argv: claudeFork, sourceSessionId: SRC });
  const forkDescriptor = JSON.parse(fs.readFileSync(forkLaunch.file, "utf8"));
  check("a fork descriptor is version 2, private, unready, with no prompt",
    forkDescriptor.version === 2 && forkDescriptor.kind === "fork" && forkDescriptor.provider === "claude" &&
    JSON.stringify(forkDescriptor.argv) === JSON.stringify(claudeFork) && forkDescriptor.ready === false &&
    !Object.hasOwn(forkDescriptor, "prompt") && (fs.statSync(forkLaunch.file).mode & 0o777) === 0o600 &&
    forkLaunch.env.REPORT_VIEWER_AGENT_LAUNCH_PROVIDER === "claude" &&
    claimAgentLaunch(forkLaunch.file, forkId, root) === null, JSON.stringify(forkDescriptor));
  check("a fork prepare sweeps hour-old descriptors and receipts, keeping fresh ones",
    !fs.existsSync(staleDescriptor) && !fs.existsSync(staleReceipt) && fs.existsSync(freshReceipt));
  check("a fork prepare refuses an argv that is not a fork, before writing anything", [
    { provider: "claude", argv: claudeFork.filter((arg) => arg !== "--fork-session") },
    { provider: "claude", argv: claudeFork, prompt: undefined, cwd: path.join(root, "absent") },
  ].every(({ cwd: badCwd, ...settings }) => {
    const id = randomUUID();
    return throws(() => prepareAgentLaunch({ directory: forkDirectory, terminalId: id, cwd: badCwd || root, kind: "fork", ...settings })) &&
      readAgentLaunchStatus(forkDirectory, id) === "missing";
  }) && throws(() => prepareAgentLaunch({ directory: forkDirectory, terminalId: randomUUID(), cwd: root, kind: "duplicate", provider: "claude", prompt: "x" })));
  readyAgentLaunch(forkLaunch.file);
  const forkCommand = claimAgentLaunch(forkLaunch.file, forkId, root, {});
  const forkRoundTrip = execFileSync("/bin/zsh", ["-f", "-c", 'claude() { printf "%s\\n" "$@"; }; eval "$1"', "fixture", forkCommand], { cwd: root, encoding: "utf8" });
  check("a fork claim returns exactly the shell-quoted argv, once",
    forkRoundTrip === `${claudeFork.slice(1).join("\n")}\n` && claimAgentLaunch(forkLaunch.file, forkId, root, {}) === null &&
    readAgentLaunchStatus(forkDirectory, forkId) === "claimed", forkRoundTrip);
  // A tampered descriptor is re-validated at claim time.
  const tamperedId = randomUUID();
  const tampered = prepareAgentLaunch({ directory: forkDirectory, terminalId: tamperedId, cwd: root, kind: "fork", provider: "codex", argv: codexFork, sourceSessionId: SRC });
  readyAgentLaunch(tampered.file);
  const tamperedBody = JSON.parse(fs.readFileSync(tampered.file, "utf8"));
  fs.writeFileSync(tampered.file, JSON.stringify({ ...tamperedBody, argv: ["codex", "exec", "touch /tmp/no"] }), { mode: 0o600 });
  check("a fork descriptor whose argv was changed after prepare is refused at claim",
    throws(() => claimAgentLaunch(tampered.file, tamperedId, root, {})) && readAgentLaunchStatus(forkDirectory, tamperedId) === "ready");
  // A version-2 file that is not a fork is not a launch this helper knows.
  fs.writeFileSync(tampered.file, JSON.stringify({ ...tamperedBody, kind: "other", ready: true }), { mode: 0o600 });
  check("a version-2 descriptor of another kind is refused (only v1 and v2 fork are claimable)",
    throws(() => claimAgentLaunch(tampered.file, tamperedId, root, {})));
  // The helper: one stderr notice (fixed text + the source id's 8 hex digits),
  // the command alone on stdout.
  const helperId = randomUUID();
  const helperLaunch = prepareAgentLaunch({ directory: forkDirectory, terminalId: helperId, cwd: root, kind: "fork", provider: "codex", argv: codexFork, sourceSessionId: SRC });
  readyAgentLaunch(helperLaunch.file);
  const helper = await new Promise((resolve) => {
    // Without the shim's REPORT_VIEWER_REAL_CODEX (an app terminal exports it),
    // which would prefix the native-binary assignments to the command.
    const env = { ...process.env, REPORT_VIEWER_REAL_CODEX: "" };
    const child = spawn(process.execPath, [path.join(repo, "agent-launch.js"), "--claim", helperLaunch.file, helperId], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
  check("the helper prints the fork notice on stderr and only the command on stdout",
    helper.code === 0 && helper.stderr === "report-viewer: forking Codex session f0f0f0f0...\n" &&
    helper.stdout.startsWith("'codex' '-c'") && helper.stdout.endsWith(`'--no-daemon' '${SRC}'`), JSON.stringify(helper));

  // The review's shell inherits no REPORT_VIEWER_* flags (0.4), so the helper
  // builds Codex's permission from the descriptor alone: a stripped env runs
  // the sandbox the server wrote, and the owner's flag in its env changes nothing.
  const claimSandbox = async (env) => {
    const sandboxId = randomUUID();
    const sandboxLaunch = prepareAgentLaunch({ directory, terminalId: sandboxId, cwd: root, provider: "codex", codexPermission: "sandbox", prompt: "review" });
    readyAgentLaunch(sandboxLaunch.file);
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(repo, "agent-launch.js"), "--claim", sandboxLaunch.file, sandboxId], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => { stdout += data; });
      child.stderr.on("data", (data) => { stderr += data; });
      child.on("exit", (code) => resolve({ code, stdout, stderr }));
    });
    return { ...result, codexPermission: JSON.parse(fs.readFileSync(`${sandboxLaunch.file}.claimed`, "utf8")).codexPermission };
  };
  const SANDBOX_COMMAND = "'codex' '--sandbox' 'workspace-write' '--ask-for-approval' 'on-request' '--' 'review'";
  const stripped = await claimSandbox({ PATH: process.env.PATH || "/usr/bin:/bin" });
  check("the claim helper with a stripped env runs the descriptor's sandbox argv",
    stripped.code === 0 && stripped.stdout === SANDBOX_COMMAND && stripped.codexPermission === "sandbox", JSON.stringify(stripped));
  const flagged = await claimSandbox({ PATH: process.env.PATH || "/usr/bin:/bin", REPORT_VIEWER_REVIEWS_CODEX_BYPASS: "1", SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "1" });
  check("the owner's bypass flag in the helper's env changes nothing",
    flagged.code === 0 && flagged.stdout === SANDBOX_COMMAND, JSON.stringify(flagged));

  const expiredId = randomUUID();
  const expired = prepareAgentLaunch({ directory, terminalId: expiredId, cwd: root, prompt });
  const stale = JSON.parse(fs.readFileSync(expired.file, "utf8"));
  fs.writeFileSync(expired.file, JSON.stringify({ ...stale, ready: true, expiresAt: Date.now() - 1 }));
  check("suspended/orphan startup cannot claim an expired descriptor", throws(() => claimAgentLaunch(expired.file, expiredId, root)) && throws(() => readyAgentLaunch(expired.file)) && !fs.existsSync(`${expired.file}.claimed`));

  const raceId = randomUUID();
  const race = prepareAgentLaunch({ directory, terminalId: raceId, cwd: root, prompt });
  const claimants = [0, 1].map(() => {
    const child = spawn(process.execPath, [path.join(repo, "agent-launch.js"), "--claim", race.file, raceId], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    return { child, result: new Promise((resolve) => child.on("exit", (code) => resolve({ code, output }))), output: () => output };
  });
  await sleep(100);
  check("startup helper waits for durable terminal registration", claimants.every((entry) => entry.output() === "" && entry.child.exitCode === null));
  readyAgentLaunch(race.file);
  const claims = await Promise.all(claimants.map((entry) => entry.result));
  check("concurrent startup helpers deliver the prompt at most once", claims.every((entry) => entry.code === 0) && claims.filter((entry) => entry.output).length === 1 && readAgentLaunchStatus(directory, raceId) === "claimed");

  // The ptyhost host, then (phase 3 increment 3.24) with a REPORT_VIEWER_ZSH
  // that names a missing file: no zsh.
  for (const noZsh of [false, true]) {
    const fixtureRoot = path.join(root, noZsh ? "no-zsh" : "ptyhost");
    fs.mkdirSync(fixtureRoot);
    const fakeScript = `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
const path = require('node:path');
const id = process.env.REPORT_VIEWER_SIGNAL_URL.match(/terminals\/([^/]+)/)[1];
const file = path.join(process.env.RV_LAUNCH_FIXTURE_DIR, id + '.json');
let previous = null;
try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
const record = { argv: process.argv.slice(2), cwd: process.cwd(), input: '', starts: (previous?.starts || 0) + 1,
  invocationToken: process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN,
  initialLaunchEnv: process.env.REPORT_VIEWER_AGENT_LAUNCH_FILE || null,
  managedRoot: process.env.CODEX_MANAGED_PACKAGE_ROOT || null };
const save = () => fs.writeFileSync(file, JSON.stringify(record));
save();
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on('data', chunk => { record.input += chunk.toString(); save(); });
process.stdout.write('FAKE_REVIEW_READY\r\n');
`;
    for (const name of ["claude", "agent"]) fs.writeFileSync(path.join(fixtureRoot, name), fakeScript, { mode: 0o755 });
    // Codex as npm installs it: the launch must skip the node launcher.
    const codex = npmCodexLayout(path.join(fixtureRoot, "npm"), {
      launcherText: `#!/bin/sh\ntouch '${path.join(fixtureRoot, "launcher-ran")}'\nexit 1\n`,
      nativeText: fakeScript,
    });
    const child = spawn(process.execPath, [self, "--host-worker"], {
      cwd: repo,
      env: { ...process.env,
        REPORT_VIEWER_ENV_FILES: path.join(fixtureRoot, "no-env"),
        REPORT_VIEWER_STATE_DIR: path.join(fixtureRoot, "state"),
        REPORT_VIEWER_BIN_DIR_OVERRIDE: path.join(fixtureRoot, "bin"),
        REPORT_VIEWER_WORKTREES_ROOT: path.join(fixtureRoot, "worktrees"),
        REPORT_VIEWER_REAL_CODEX: codex.launcher,
        REPORT_VIEWER_REAL_CLAUDE: path.join(fixtureRoot, "claude"),
        REPORT_VIEWER_REAL_AGENT: path.join(fixtureRoot, "agent"),
        RV_LAUNCH_FIXTURE_DIR: fixtureRoot,
        RV_LAUNCH_CODEX_ROOT: codex.root,
        SHELL: "/bin/bash",
        ...(noZsh ? { REPORT_VIEWER_ZSH: path.join(fixtureRoot, "missing", "zsh"), RV_LAUNCH_EXPECT_NO_ZSH: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    const code = await new Promise((resolve) => child.on("exit", resolve));
    clearTimeout(timer);
    check(noZsh ? "ptyhost with no zsh: the launch is 409 zsh-missing, a plain terminal still spawns"
      : "ptyhost interactive launch integration", code === 0, output.trim().slice(-2000));
    try { execFileSync("pkill", ["-f", fixtureRoot], { stdio: "ignore" }); } catch {}
  }
} finally {
  try { execFileSync("pkill", ["-f", root], { stdio: "ignore" }); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-agent-launch");
