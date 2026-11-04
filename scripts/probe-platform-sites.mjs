#!/usr/bin/env node
// probe-platform-sites.mjs — PURE probe that the agents' sync ps/lsof/sqlite
// call sites stay sync through the platform adapter (platform.js, phase 3
// increment 3.2). The /signal route's atomicity depends on its one sync ps
// (docs/agents/agents.md), and the boot's registry recovery is one sync pass,
// so a site that went async (a promise where a string was), or moved to a
// callback exec, would break them without failing any parser probe.
//
// It installs a darwin adapter whose execFileSync records each call and answers
// fixture text, and whose execFile and spawn throw, then drives each real
// site through its module's exported surface:
//   - agent-recovery.js currentClaudeProviderStatus: processTreeSnapshot's
//     `ps -axo pid=,…` (PS_TREE_ARGS) and readTrustedClaudePidMap's
//     `ps -p <pid> -o lstart=` (its text read under a C time locale);
//   - readCodexThreadState: `sqlite3 -readonly -json -cmd … <db> <sql>`, and on
//     status 14 (a cold WAL) the `mode=rw` URI retry; status 1 never retries;
//   - discoverCodexResume and discoverCursorResume: `lsof -Fn -p <pid>`
//     (processes.openFilesSync);
//   - claude-session-service.js processStamp (the default pidStamp) through a
//     request's claim check: `ps -p <pid> -o lstart=`;
//   - terminal-host.js rediscoverPtyhostSessions' `ps -p <pid> -o command=`: no
//     exported path reaches it without booting a host, so its source text is
//     evaluated with its few free names stubbed;
//   - terminal-host.js killPtyhostDaemon (the create's and shutdown's kill,
//     4.12), the same way: ONE sync `pkill -f <pattern>` for both socket forms
//     of a moved record, the pattern matching either path literally and
//     sparing a near-miss; and the close's killPtyhostDaemonForClose, the one
//     site here that is async by design: the same pattern in one detached
//     pkill, spawned after the record is read and before the files are
//     unlinked in the caller's turn, settling (and cleaning again) only once
//     pkill exited; closeTerminalSession's one await is its last step.
// Each (the close's kill aside) must answer a non-thenable at once, its calls
// must carry the expected argv, and the adapter's execFile/spawn never run. No server, no real spawn; the
// default platform is restored and the temp dir removed at the end.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPlatform, defaultPlatform, useDefaultPlatform } from "../platform.js";
import { PS_TREE_ARGS } from "../agent-process.js";
import { createAgentRecovery } from "../agent-recovery.js";
import { createLogger } from "../src/server/core/logger.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.realpathSync(tmpDir("probe-platform-sites"));
const thenable = (value) => value != null && typeof value.then === "function";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = (value) => JSON.stringify(value);
// A site that throws (e.g. iterating a promise) is a failed check, not a crash.
const run = (fn) => {
  try {
    return fn();
  } catch (error) {
    return { threw: error.message };
  }
};
// The time locale a child sees: LC_ALL, else LC_TIME, else LANG.
const timeLocale = (env = {}) => env.LC_ALL || env.LC_TIME || env.LANG || "";

const LSTART = "Wed Oct 28 17:47:48 2026";
const SOCKET = path.join(tmp, "ptyhost", "sites.sock");
const CLAUDE_PID = 110;
const CLAUDE_SID = "22222222-3333-4444-8555-666666666666";
const CODEX_PID = 420;
const CODEX_SID = "33333333-4444-4555-8666-777777777777";
const CURSOR_PID = 530;
const CURSOR_SID = "44444444-5555-4666-8777-888888888888";
const STAMP_PID = 4242;
const PTYHOST_PID = 777;

// --- fixtures on disk ------------------------------------------------------------
const claudeProfile = path.join(tmp, "claude-profile");
fs.mkdirSync(path.join(claudeProfile, "sessions"), { recursive: true });
fs.writeFileSync(path.join(claudeProfile, "sessions", `${CLAUDE_PID}.json`), JSON.stringify({
  pid: CLAUDE_PID, sessionId: CLAUDE_SID, cwd: "/fx/work", procStart: LSTART, status: "Busy",
}));
const codexRoot = path.join(tmp, "codex-sessions");
const rollout = path.join(codexRoot, "2026", "10", "28", `rollout-${CODEX_SID}.jsonl`);
fs.mkdirSync(path.dirname(rollout), { recursive: true });
fs.writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: CODEX_SID, cwd: "/fx/work" } })}\n`);
const cursorRoot = path.join(tmp, "cursor-chats");
const cursorStore = path.join(cursorRoot, "a1b2c3", CURSOR_SID, "store.db");
fs.mkdirSync(path.dirname(cursorStore), { recursive: true });
fs.writeFileSync(cursorStore, "");
fs.writeFileSync(path.join(path.dirname(cursorStore), "meta.json"), JSON.stringify({ cwd: "/fx/cursor-work" }));
const codexDb = path.join(tmp, "state_5.sqlite");
const ptyhostCommand = `node ptyhost.js --id sites --sock ${SOCKET} --cwd /fx/work --cols 80 --rows 24`;

const ENV_KEYS = ["REPORT_VIEWER_AGENT_PS_TTL_MS", "REPORT_VIEWER_CODEX_STATE_DB", "REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT", "REPORT_VIEWER_CURSOR_CHAT_ROOT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.REPORT_VIEWER_AGENT_PS_TTL_MS = "0"; // no ps memo: each read is a call
process.env.REPORT_VIEWER_CODEX_STATE_DB = codexDb;
process.env.REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT = codexRoot;
process.env.REPORT_VIEWER_CURSOR_CHAT_ROOT = cursorRoot;

// --- the fake child_process ------------------------------------------------------
const calls = [];
let sqliteColdWalStatus = 14;
// What the -readonly open prints: a cold WAL by default (sqlite3 exits 14, or 1
// from 3.54 on); a real SQL error says something else.
const COLD_WAL_STDERR = "Error: unable to open database file\n";
let sqliteColdWalStderr = COLD_WAL_STDERR;
const codexRow = {
  id: CODEX_SID, rollout_path: rollout, model_provider: "openai", cwd: "/fx/work",
  sandbox_policy: "{\"type\":\"disabled\"}", approval_mode: "never", model: "gpt-fixture", reasoning_effort: "high",
  updated_at: 1793000000, updated_at_ms: 1793000000000,
  id_type: "text", rollout_path_type: "text", model_provider_type: "text", cwd_type: "text",
  sandbox_policy_type: "text", approval_mode_type: "text", model_type: "text", effort_type: "text",
  updated_at_type: "integer", updated_at_ms_type: "integer",
};
function execFileSync(cmd, args, opts) {
  calls.push({ kind: "sync", cmd, args, opts });
  if (cmd === "ps" && same(args, PS_TREE_ARGS)) {
    return [
      `  100     1   100    -1 ??       node ptyhost.js --sock ${SOCKET}`,
      `  ${CLAUDE_PID}   100   ${CLAUDE_PID}   ${CLAUDE_PID} ttys001  node /opt/claude`,
      "",
    ].join("\n");
  }
  if (cmd === "ps" && args[0] === "-p" && args[2] === "-o" && args[3] === "lstart=") return `${LSTART}\n`;
  if (cmd === "ps" && args[0] === "-p" && args[2] === "-o" && args[3] === "command=") return `${ptyhostCommand}\n`;
  if (cmd === "lsof" && same(args, ["-Fn", "-p", String(CODEX_PID)])) return `p${CODEX_PID}\nfcwd\nn/fx/work\nf5\nn${rollout}\n`;
  if (cmd === "lsof" && same(args, ["-Fn", "-p", String(CURSOR_PID)])) return `p${CURSOR_PID}\nfcwd\nn/fx\nf7\nn${cursorStore}-wal\n`;
  if (cmd === "sqlite3") {
    if (args[0] === "-readonly" && sqliteColdWalStatus) {
      throw Object.assign(new Error("Command failed: sqlite3"), {
        status: sqliteColdWalStatus, stderr: sqliteColdWalStderr,
      });
    }
    return `${JSON.stringify([codexRow])}\n`;
  }
  throw Object.assign(new Error(`unexpected sync call: ${cmd} ${args.join(" ")}`), { status: 1 });
}
const asyncCalls = [];
function execFile(cmd, args) {
  asyncCalls.push({ kind: "execFile", cmd, args });
  throw new Error(`a sync site reached the callback execFile: ${cmd}`);
}
function spawn(cmd, args) {
  asyncCalls.push({ kind: "spawn", cmd, args });
  throw new Error(`a sync site reached spawn: ${cmd}`);
}
const platform = createPlatform({
  platform: "darwin",
  // No LC_ALL: LANG alone would give ps a German date; the adapter's pin decides.
  env: { PATH: "/usr/bin:/bin", LANG: "de_DE.UTF-8" },
  execFile,
  execFileSync,
  spawn,
});
useDefaultPlatform(platform);
const callsSince = (mark) => calls.slice(mark);

try {
  check("the probe's adapter is the default platform", defaultPlatform() === platform);

  // --- agent-recovery.js ---------------------------------------------------------
  const recovery = createAgentRecovery({
    registry: { terminals: new Map(), saveTerminalRegistry() {} },
    host: { sessionSocketPath: () => SOCKET },
    claudeConfigDirForSession: () => claudeProfile,
  });

  {
    const mark = calls.length;
    const session = { id: "sites-claude", agentResume: { provider: "claude", sessionId: CLAUDE_SID } };
    const status = run(() => recovery.currentClaudeProviderStatus(session));
    const made = callsSince(mark);
    check(
      "currentClaudeProviderStatus answers at once (no promise): the live provider's pid and status",
      !thenable(status) && status?.pid === CLAUDE_PID && status.status === "busy",
      show(status),
    );
    check(
      "  its process tree is one sync `ps -axo pid=,ppid=,pgid=,tpgid=,tty=,command=` (PS_TREE_ARGS, 8 MB)",
      made[0]?.cmd === "ps" && same(made[0].args, PS_TREE_ARGS) && made[0].opts?.maxBuffer === 8 * 1024 * 1024,
      show(made[0] && { cmd: made[0].cmd, args: made[0].args }),
    );
    check(
      "  and the PID map's start check is a sync `ps -p <pid> -o lstart=`",
      made.length === 2 && made[1].cmd === "ps" && same(made[1].args, ["-p", String(CLAUDE_PID), "-o", "lstart="]),
      show(made.map((call) => [call.cmd, ...call.args])),
    );
    check(
      "  read under a C time locale (Date.parse reads it whatever the server's LANG)",
      made.every((call) => /^(C|POSIX)(\.|$)/.test(timeLocale(call.opts?.env))),
      show(made.map((call) => timeLocale(call.opts?.env))),
    );
  }

  {
    const mark = calls.length;
    sqliteColdWalStatus = 14;
    const state = run(() => recovery.readCodexThreadState(CODEX_SID));
    const made = callsSince(mark);
    const expectedArgs = ["-json", "-cmd", ".timeout 1000", "-cmd", "PRAGMA query_only=ON;"];
    const uri = pathToFileURL(codexDb);
    uri.searchParams.set("mode", "rw");
    check(
      "readCodexThreadState answers at once (no promise) after a cold-WAL retry",
      !thenable(state) && state?.id === CODEX_SID && state.model === "gpt-fixture",
      show(state),
    );
    check(
      "  first a sync `sqlite3 -readonly -json -cmd .timeout 1000 -cmd PRAGMA query_only=ON; <db> <sql>`",
      made[0]?.cmd === "sqlite3" && same(made[0].args.slice(0, -1), ["-readonly", ...expectedArgs, codexDb])
        && /^SELECT id, rollout_path\b/.test(made[0].args.at(-1)) && made[0].args.at(-1).includes(`'${CODEX_SID}'`)
        && made[0].opts?.timeout === 2000 && made[0].opts?.maxBuffer === 1024 * 1024
        && same(made[0].opts?.stdio, ["ignore", "pipe", "pipe"]),
      show(made[0] && { args: made[0].args.slice(0, -1), timeout: made[0].opts?.timeout }),
    );
    check(
      "  then, on status 14, the same query on the mode=rw URI (no -readonly)",
      made.length === 2 && made[1].cmd === "sqlite3" && same(made[1].args.slice(0, -1), [...expectedArgs, uri.href])
        && made[1].args.at(-1) === made[0].args.at(-1),
      show(made[1]?.args.slice(0, -1)),
    );

    const newMark = calls.length;
    sqliteColdWalStatus = 1;
    const newSqlite = run(() => recovery.readCodexThreadState(CODEX_SID));
    check(
      "  sqlite3 3.54+'s cold WAL (status 1, \"unable to open database file\") takes the same mode=rw retry",
      !thenable(newSqlite) && newSqlite?.id === CODEX_SID && callsSince(newMark).length === 2
        && same(callsSince(newMark)[1].args.slice(0, -1), [...expectedArgs, uri.href]),
      show(callsSince(newMark).map((call) => call.args[0])),
    );

    const failMark = calls.length;
    sqliteColdWalStderr = "Parse error: no such table: threads\n";
    const failed = run(() => recovery.readCodexThreadState(CODEX_SID));
    check(
      "  an SQL error (status 1) is null at once, never retried",
      failed === null && callsSince(failMark).length === 1,
      show(callsSince(failMark).map((call) => call.args[0])),
    );
    sqliteColdWalStatus = 14;
    sqliteColdWalStderr = COLD_WAL_STDERR;
  }

  {
    const mark = calls.length;
    const resume = run(() => recovery.discoverCodexResume({ id: "sites-codex", cwd: "/fx/work" }, CODEX_PID));
    const made = callsSince(mark);
    check(
      "discoverCodexResume answers at once (no promise): the rollout its process holds open",
      !thenable(resume) && resume?.session_id === CODEX_SID && resume.transcript_path === rollout,
      show(resume),
    );
    check(
      "  through one sync `lsof -Fn -p <pid>`",
      made.length === 1 && made[0].cmd === "lsof" && same(made[0].args, ["-Fn", "-p", String(CODEX_PID)]),
      show(made.map((call) => [call.cmd, ...call.args])),
    );
  }

  {
    const mark = calls.length;
    const resume = run(() => recovery.discoverCursorResume({ id: "sites-cursor", cwd: "/fx" }, CURSOR_PID));
    const made = callsSince(mark);
    check(
      "discoverCursorResume answers at once (no promise): the chat store its process holds open",
      !thenable(resume) && resume?.session_id === CURSOR_SID && resume.transcript_path === cursorStore
        && resume.cwd === "/fx/cursor-work",
      show(resume),
    );
    check(
      "  through one sync `lsof -Fn -p <pid>`",
      made.length === 1 && made[0].cmd === "lsof" && same(made[0].args, ["-Fn", "-p", String(CURSOR_PID)]),
      show(made.map((call) => [call.cmd, ...call.args])),
    );
  }

  // --- claude-session-service.js processStamp (the default pidStamp) ----------------
  // The cswap-accounts plugin's (3.18; its platform is the plugin's
  // ctx.platform, here the recording default). A tree without the plugin (a
  // published one) skips the block.
  if (!fs.existsSync(new URL("../plugins/cswap-accounts/server/claude-session-service.js", import.meta.url))) {
    console.log("note: no plugins/cswap-accounts in this tree: the session service's processStamp is not checked");
  } else {
    const { createClaudeSessionService } = await import("../plugins/cswap-accounts/server/claude-session-service.js");
    const terminalId = "55555555-6666-4777-8888-999999999999";
    const runId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const token = "rv_sites";
    const statePath = path.join(tmp, "claude-accounts.json");
    fs.writeFileSync(statePath, JSON.stringify({
      version: 2,
      entries: {
        [terminalId]: {
          account: { number: 1, email: "ada@example.test" }, runId, invocationToken: token,
          pid: STAMP_PID, pidStamp: LSTART, active: true, loginProfile: "shared",
        },
      },
      rateLimits: {},
    }));
    const never = () => { throw new Error("the claim check reads no accounts or credentials"); };
    const service = createClaudeSessionService({
      enabled: true, statePath, cswapPath: "/fx/bin/cswap", claudePath: "/fx/bin/claude",
      terminals: new Map([[terminalId, { id: terminalId, agentInvocationToken: token }]]),
      accounts: { read: never }, credentials: { read: never }, profiles: {},
      platform: defaultPlatform(),
      log: { warn() {}, error() {}, log() {} },
    });
    const mark = calls.length;
    let answer;
    try {
      answer = await service.request(terminalId, { action: "cancel", runId, pid: STAMP_PID, invocationToken: token, migrationId: "m" });
    } catch (error) {
      answer = { threw: error.message };
    }
    service.stop();
    const made = callsSince(mark);
    check(
      "claude-session-service: a claim check matches the stored stamp (processStamp answered a string at once)",
      answer?.ok === true,
      show(answer),
    );
    check(
      "  through one sync `ps -p <pid> -o lstart=` (1s timeout)",
      made.length === 1 && made[0].cmd === "ps" && same(made[0].args, ["-p", String(STAMP_PID), "-o", "lstart="])
        && made[0].opts?.timeout === 1000,
      show(made.map((call) => [call.cmd, ...call.args])),
    );
  }

  // --- terminal-host.js rediscoverPtyhostSessions -----------------------------------
  {
    const source = fs.readFileSync(path.join(ROOT, "terminal-host.js"), "utf8");
    const match = /\n((?:async\s+)?function rediscoverPtyhostSessions\(knownIds\) \{\n[\s\S]*?\n\})\n/.exec(source);
    check("terminal-host.js still declares rediscoverPtyhostSessions(knownIds)", Boolean(match));
    if (match) {
      const ptyhostDir = path.join(tmp, "ptyhost");
      fs.mkdirSync(ptyhostDir, { recursive: true });
      fs.writeFileSync(path.join(ptyhostDir, "sites.pid.json"), "{}");
      // The function's free names, stubbed. A new one is a ReferenceError here:
      // stub it too.
      const stubs = {
        fsSync: fs,
        os,
        PTYHOST_DIR: ptyhostDir,
        readPtyhostRecord: () => ({ pid: PTYHOST_PID, sock: SOCKET }),
        processAlive: (pid) => pid === PTYHOST_PID,
        readPtyhostExitRecord: () => null,
        ptyhostSocketForms: () => [SOCKET],
        parsePtyhostArgv: () => ({ cwd: "/fx/work", cols: 80, rows: 24 }),
        defaultPlatform,
        log: createLogger("terminals", { console: { warn() {}, log() {}, error() {} } }),
      };
      const mark = calls.length;
      const recovered = run(() => {
        const rediscover = new Function(...Object.keys(stubs), `return ${match[1]};`)(...Object.values(stubs));
        return rediscover(new Set());
      });
      const made = callsSince(mark);
      check(
        "rediscoverPtyhostSessions answers at once (no promise): the live daemon re-adopted",
        !thenable(recovered) && Array.isArray(recovered) && recovered.length === 1 && recovered[0].id === "sites",
        show(recovered),
      );
      check(
        "  its argv check is one sync `ps -p <pid> -o command=`",
        made.length === 1 && made[0].cmd === "ps" && same(made[0].args, ["-p", String(PTYHOST_PID), "-o", "command="]),
        show(made.map((call) => [call.cmd, ...call.args])),
      );
    }
  }

  // --- terminal-host.js killPtyhostDaemon, killPtyhostDaemonForClose (4.12) ----------
  // One process-table scan whatever the forms (a record whose socket moved
  // carries two, which as two calls blocked the loop 60-80 ms). The create's
  // and shutdown's kill stays sync; the close's runs the same pkill off the
  // loop, with the record read and the files unlinked in the caller's turn.
  {
    const source = fs.readFileSync(path.join(ROOT, "terminal-host.js"), "utf8");
    const fn = (name, params) => new RegExp(`\\n((?:async\\s+)?function ${name}\\(${params}\\) \\{\\n[\\s\\S]*?\\n\\})\\n`).exec(source)?.[1];
    const kill = fn("killPtyhostDaemon", "id");
    const forClose = fn("killPtyhostDaemonForClose", "id");
    const files = fn("removePtyhostFiles", "id");
    const pattern = fn("argvPathPattern", "paths");
    const close = fn("closeTerminalSession", "id");
    check("terminal-host.js still declares killPtyhostDaemon, killPtyhostDaemonForClose, removePtyhostFiles, argvPathPattern and closeTerminalSession",
      Boolean(kill && forClose && files && pattern && close));
    // The moved form carries ERE metacharacters, as a real path may.
    const moved = path.join(tmp, "alias (old)+", "ptyhost", "sites.sock");
    const events = [];
    const pkills = [];
    let child = null;
    const stubs = {
      execFileSync: (cmd, args) => {
        pkills.push([cmd, ...args]);
        events.push("execFileSync");
        throw Object.assign(new Error("Command failed: pkill"), { status: 1 }); // nothing matched
      },
      spawn: (cmd, args, opts) => {
        pkills.push([cmd, ...args]);
        events.push(`spawn ${JSON.stringify(opts)}`);
        const handlers = {};
        child = {
          once: (name, handler) => { handlers[name] = handler; },
          unref: () => events.push("unref"),
          exit: () => handlers.exit?.(1, null),
        };
        return child;
      },
      fsSync: { unlinkSync: (file) => events.push(`unlink ${path.basename(file)}`) },
      ptyhostSocketForms: () => {
        events.push("forms");
        return [SOCKET, moved];
      },
      ptyhostSocketForId: () => SOCKET,
      ptyhostSocketInodePath: () => SOCKET,
      ptyhostPidPath: () => path.join(tmp, "ptyhost", "sites.pid.json"),
      ptyhostExitPath: () => path.join(tmp, "ptyhost", "sites.exit.json"),
      ptyhostLogPath: () => path.join(tmp, "ptyhost", "sites.log"),
      removeTerminalTranscript: () => events.push("transcript"),
    };
    const build = (body) => new Function(...Object.keys(stubs), `${pattern}\n${files}\nreturn ${body};`)(...Object.values(stubs));
    if (kill && files && pattern) {
      const answer = run(() => build(kill)("sites"));
      check(
        "killPtyhostDaemon answers at once (no promise) after ONE sync `pkill -f <pattern>` for both socket forms, then unlinks",
        !thenable(answer) && !answer?.threw && pkills.length === 1 && pkills[0][0] === "pkill" && pkills[0][1] === "-f"
          && pkills[0].length === 3 && events.indexOf("execFileSync") < events.indexOf("unlink sites.pid.json"),
        show({ answer, pkills, events }),
      );
      // pkill -f reads an ERE; escaped literals and `|` mean the same in a JS RegExp.
      const re = pkills.length === 1 ? run(() => new RegExp(pkills[0][2])) : null;
      const argv = (sock) => `node ptyhost.js --id sites --sock ${sock} --cwd /fx/work`;
      check(
        "  the pattern matches a daemon's argv naming either form, literally (a near-miss path is spared)",
        re instanceof RegExp && re.test(argv(SOCKET)) && re.test(argv(moved))
          && !re.test(argv(SOCKET.replace(/\.sock$/, "xsock"))) && !re.test(argv(moved.replace("(old)+", "old")))
          && !re.test(argv(path.join(tmp, "ptyhost", "other.sock"))),
        show(pkills[0]),
      );
    }
    if (forClose && files && pattern) {
      events.length = 0;
      pkills.length = 0;
      const expected = run(() => build("argvPathPattern")([SOCKET, moved]));
      const answer = run(() => build(forClose)("sites"));
      const inTurn = [...events];
      const pidUnlink = inTurn.indexOf("unlink sites.pid.json");
      check(
        "killPtyhostDaemonForClose: in the caller's turn the record is read, ONE detached `pkill -f <pattern>` spawned (never unref'd: the close awaits it), then the files unlinked",
        thenable(answer) && inTurn[0] === "forms" && pkills.length === 1 && pkills[0][1] === "-f" && pkills[0][2] === expected
          && inTurn[1] === `spawn ${JSON.stringify({ detached: true, stdio: "ignore" })}` && pidUnlink > 1
          && !inTurn.includes("execFileSync") && !inTurn.includes("transcript") && !inTurn.includes("unref"),
        show({ inTurn, pkills }),
      );
      let settled = false;
      if (thenable(answer)) answer.then(() => { settled = true; });
      await new Promise((resolve) => setImmediate(resolve));
      const beforeExit = settled;
      child?.exit();
      await new Promise((resolve) => setImmediate(resolve));
      const after = events.slice(inTurn.length);
      check(
        "  it settles only once pkill exited, then unlinks the files and the transcript again (a daemon's late exit record or trim)",
        !beforeExit && settled && after.includes("unlink sites.exit.json") && after.includes("transcript"),
        show({ beforeExit, settled, after }),
      );
    }
    if (close) {
      const body = close.slice(close.indexOf("{"));
      const awaits = [...body.matchAll(/\bawait\b/g)];
      check(
        "closeTerminalSession: the close's kill is killPtyhostDaemonForClose, and its one await comes after the registry save and sleep-inhibitor update",
        /killPtyhostDaemonForClose\(id\)/.test(body) && !/killPtyhostDaemon\(id\)/.test(body) && awaits.length === 1
          && awaits[0].index > body.indexOf("hooks.updateSleepInhibitor()") && body.indexOf("hooks.updateSleepInhibitor()") > body.indexOf("saveTerminalRegistry()"),
        show({ awaits: awaits.length }),
      );
    }
  }

  check(
    "no site reached the callback execFile or spawn",
    asyncCalls.length === 0,
    show(asyncCalls),
  );
  const counts = platform.spawnCounts();
  check(
    "spawnCounts counted every sync call by command",
    counts.ps === calls.filter((call) => call.cmd === "ps").length
      && counts.lsof === calls.filter((call) => call.cmd === "lsof").length
      && counts.sqlite3 === calls.filter((call) => call.cmd === "sqlite3").length,
    show(counts),
  );
} finally {
  useDefaultPlatform(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
check("the default platform is restored (a fresh caps-less instance)", defaultPlatform() !== platform);

finish("probe-platform-sites");
