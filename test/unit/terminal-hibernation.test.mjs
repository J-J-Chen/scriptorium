// Idle hibernation and the terminal caps (phase 5 increment 5.22): the ps
// verdict table (agent-process.js psTreeHibernationVerdict: only the agent
// and its MCP servers are its own, anything else under it is a job), the sweep's rules over a fake host (off at 0
// hours with no timer and no ps, at most 4 per sweep, oldest first, kept
// verdicts last so ineligible terminals cannot starve the rest, no ps without a
// candidate, the guard, the mark), the user's Hibernate and Wake answers (a
// wake waits for a hibernation still in flight; one closed while its daemon
// ended is 404, unreported), a job re-parented off the tree that still holds
// the terminal's tty, and the caps (nothing counted
// or posted at 0, boot resolving a left card, one card per crossing, the hard
// cap's exact 429). probe-idle-hibernate
// runs the same rules on a real server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { psTreeHibernationVerdict } from "../../agent-process.js";
import {
  MAX_PER_SWEEP,
  MAX_VETS_PER_SWEEP,
  SOFT_CAP_KEY,
  createIdleHibernation,
  createTerminalCaps,
  hibernationMessage,
  idleTimings,
  stateBlocker,
} from "../../src/server/terminals/hibernation.js";

const SOCK = "/tmp/fx-state/ptyhost/aaaaaaaa-0001.sock";
const DAEMON = `node /opt/fx/ptyhost.js --sock ${SOCK} --transcript /tmp/fx-state/transcripts/a.log`;
// pid ppid pgid tpgid tty command
const ps = (...rows) => rows.map((row) => row.join(" ")).join("\n");
const host = [100, 1, 100, -1, "??", DAEMON];
const shellFg = [101, 100, 101, 101, "ttys001", "-zsh"];
const shellBg = (fg) => [101, 100, 101, fg, "ttys001", "-zsh"];

test("verdict: the shell alone, owning its tty, may hibernate", () => {
  assert.deepEqual(psTreeHibernationVerdict(ps(host, shellFg), [SOCK]), { ok: true, kind: "shell" });
});

test("verdict: a foreground job, a background job or two children keep it", () => {
  const sleepFg = psTreeHibernationVerdict(ps(host, shellBg(102), [102, 101, 102, 102, "ttys001", "sleep 600"]), [SOCK]);
  assert.equal(sleepFg.ok, false);
  assert.equal(sleepFg.kind, "job");
  assert.match(sleepFg.detail, /sleep 600/);
  const sleepBg = psTreeHibernationVerdict(ps(host, shellFg, [102, 101, 102, 101, "ttys001", "sleep 600"]), [SOCK]);
  assert.equal(sleepBg.kind, "job");
  const nohup = psTreeHibernationVerdict(ps(host, shellFg, [102, 101, 102, 101, "ttys001", "node dev-server.js"],
    [103, 101, 103, 101, "ttys001", "sleep 600"]), [SOCK]);
  assert.equal(nohup.kind, "jobs");
  // A wrapper with two children before any provider is a job, not an agent.
  const forked = psTreeHibernationVerdict(ps(host, shellBg(102), [102, 101, 102, 102, "ttys001", "bash run.sh"],
    [103, 102, 102, 102, "ttys001", "codex"], [104, 102, 102, 102, "ttys001", "sleep 60"]), [SOCK], { provider: "codex" });
  assert.equal(forked.kind, "job");
  // The shell not owning its tty with no child of its own is a no too.
  assert.equal(psTreeHibernationVerdict(ps(host, shellBg(555)), [SOCK]).kind, "job");
});

test("verdict: a foreground agent the spec names, its tool servers under it, may hibernate", () => {
  const codexTree = ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "node /opt/fx/bin/codex"],
    [103, 102, 102, 102, "ttys001", "/opt/fx/vendor/aarch64/bin/codex"],
    [104, 103, 104, 102, "ttys001", "node mcp-server.js"],
    [105, 104, 105, -1, "??", "fx-browser --headless"]);
  assert.deepEqual(psTreeHibernationVerdict(codexTree, [SOCK], { provider: "codex" }),
    { ok: true, kind: "agent", provider: "codex", pid: 102 });
  // Through the session runner (a single-child wrapper) to Claude on its own pty.
  const claudeTree = ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "node /opt/fx/claude-session-runner.js --settings /tmp/fx.json"],
    [103, 102, 103, 103, "ttys009", "claude --resume x"],
    [104, 103, 104, 103, "ttys009", "node mcp.js"]);
  assert.equal(psTreeHibernationVerdict(claudeTree, [SOCK], { provider: "claude" }).kind, "agent");
  assert.equal(psTreeHibernationVerdict(codexTree, [SOCK]).kind, "not-resumable");
  assert.equal(psTreeHibernationVerdict(codexTree, [SOCK], { provider: "claude" }).kind, "state-mismatch");
  assert.equal(psTreeHibernationVerdict(ps(host, shellFg), [SOCK], { provider: "codex" }).kind, "state-mismatch");
  // A backgrounded agent is a job.
  assert.equal(psTreeHibernationVerdict(ps(host, shellFg, [102, 101, 102, 101, "ttys001", "codex"]), [SOCK],
    { provider: "codex" }).kind, "job");
});

test("verdict: work the agent started off its tty keeps the terminal", () => {
  // Claude Code's background Bash command: setsid, no controlling tty.
  const claudeBg = psTreeHibernationVerdict(ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "claude --resume x"],
    [103, 102, 102, 102, "ttys001", "node mcp.js"],
    [104, 102, 104, 0, "??", "/bin/zsh -c npm run dev"],
    [105, 104, 104, 0, "??", "node fx-dev-server.js"]), [SOCK], { provider: "claude" });
  assert.deepEqual([claudeBg.ok, claudeBg.kind, claudeBg.provider], [false, "job", "claude"]);
  assert.match(claudeBg.detail, /npm run dev/);
  // A Codex background terminal: a shell on a pty of its own, under the native binary.
  const codexBg = psTreeHibernationVerdict(ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "node /opt/fx/bin/codex"],
    [103, 102, 102, 102, "ttys001", "/opt/fx/vendor/aarch64/bin/codex"],
    [104, 103, 104, 102, "ttys001", "node mcp-server.js"],
    [106, 103, 106, 106, "ttys044", "/bin/zsh -lc fx-watch"]), [SOCK], { provider: "codex" });
  assert.deepEqual([codexBg.ok, codexBg.kind], [false, "job"]);
  assert.match(codexBg.detail, /fx-watch/);
  // The user's Hibernate names it like any job.
  assert.match(hibernationMessage("busy", codexBg.detail), /fx-watch/);
});

test("verdict: only the agent and its MCP servers are its own; anything else on its tty keeps it", () => {
  const claude = (...rows) => psTreeHibernationVerdict(ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "node /opt/fx/claude-session-runner.js --settings /tmp/fx.json"],
    [103, 102, 103, 103, "ttys009", "claude --resume x"], ...rows), [SOCK], { provider: "claude" });
  // MCP servers in the agent's group on its tty, whatever they start (npx's
  // node, a browser) included.
  assert.equal(claude(
    [104, 103, 103, 103, "ttys009", "npm exec fx-devtools-mcp@latest --headless"],
    [105, 104, 103, 103, "ttys009", "node /tmp/fx-npx/fx-devtools-mcp"],
    [106, 105, 106, -1, "??", "fx-browser --headless"],
    [107, 103, 103, 103, "ttys009", "uvx --with mcp<2 fx-cloud-mcp"],
    [108, 103, 103, 103, "ttys009", "npx -y @modelcontextprotocol/server-fx"]).kind, "agent");
  // A language server, a sleep inhibitor or any other helper on its tty is not
  // the agent's own.
  for (const command of ["fx-language-server --stdio", "caffeinate -i -t 300", "node fx-dev-server.js"]) {
    const verdict = claude([104, 103, 103, 103, "ttys009", "node fx-mcp-server.js"], [105, 103, 103, 103, "ttys009", command]);
    assert.deepEqual([verdict.ok, verdict.kind, verdict.detail], [false, "job", command], command);
  }
  // A command naming MCP that left the agent's tty is background work, not a server.
  assert.equal(claude([104, 103, 104, 0, "??", "/bin/zsh -c node fx-mcp-server.js"]).kind, "job");
  // Codex's code-mode host is Codex's own, walked like Codex: what it starts is checked too.
  const codex = (...rows) => psTreeHibernationVerdict(ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "/opt/fx/vendor/aarch64/bin/codex -c x=1"],
    [103, 102, 103, 102, "ttys001", "fx-cloud-mcp"],
    [104, 102, 104, 102, "ttys001", "/opt/fx/vendor/aarch64/bin/codex-code-mode-host"], ...rows), [SOCK], { provider: "codex" });
  assert.equal(codex().kind, "agent");
  assert.equal(codex([105, 104, 105, 102, "ttys001", "sleep 600"]).kind, "job");
  // ...but only under Codex.
  assert.equal(claude([104, 103, 103, 103, "ttys009", "/opt/fx/vendor/aarch64/bin/codex-code-mode-host"]).kind, "job");
});

test("verdict: a job re-parented off the tree that still holds the terminal's tty keeps it", () => {
  // `( sleep 600 & )`: the subshell exited, launchd adopted the sleep, which still holds ttys001.
  const orphan = [300, 1, 299, 101, "ttys001", "sleep 600"];
  const shell = psTreeHibernationVerdict(ps(host, shellFg, orphan), [SOCK]);
  assert.deepEqual([shell.ok, shell.kind, shell.detail], [false, "job", "sleep 600"]);
  assert.match(hibernationMessage("busy", shell.detail), /sleep 600/);
  const two = psTreeHibernationVerdict(ps(host, shellFg, orphan, [301, 1, 301, -1, "ttys001", "fx-watch --poll"]), [SOCK]);
  assert.deepEqual([two.ok, two.kind, two.detail], [false, "jobs", "sleep 600; fx-watch --poll"]);
  // Under an agent: on the shell's tty, or on the agent's own pty (the session runner's).
  const agent = (...rows) => psTreeHibernationVerdict(ps(host, shellBg(102),
    [102, 101, 102, 102, "ttys001", "node /opt/fx/claude-session-runner.js --settings /tmp/fx.json"],
    [103, 102, 103, 103, "ttys009", "claude --resume x"],
    [104, 103, 103, 103, "ttys009", "node fx-mcp-server.js"], ...rows), [SOCK], { provider: "claude" });
  assert.equal(agent().kind, "agent");
  for (const tty of ["ttys001", "ttys009"]) {
    const verdict = agent([310, 1, 310, 103, tty, "node fx-dev-server.js"]);
    assert.deepEqual([verdict.ok, verdict.kind, verdict.provider, verdict.detail], [false, "job", "claude", "node fx-dev-server.js"], tty);
  }
  // Another terminal's processes, a no-tty daemon and the daemon's own tree are not holders.
  assert.deepEqual(psTreeHibernationVerdict(ps(host, shellFg, [400, 1, 400, -1, "??", "fx-daemon"],
    [401, 1, 401, 401, "ttys002", "-zsh"], [402, 401, 402, 401, "ttys002", "sleep 600"]), [SOCK]), { ok: true, kind: "shell" });
  assert.equal(agent([400, 1, 400, -1, "??", "fx-daemon"], [401, 1, 401, 401, "ttys002", "sleep 600"]).kind, "agent");
});

test("verdict: no daemon, two daemons or a daemon with more than its shell are a no", () => {
  assert.equal(psTreeHibernationVerdict(ps(shellFg), [SOCK]).kind, "no-host");
  assert.equal(psTreeHibernationVerdict(ps(host, [200, 1, 200, -1, "??", DAEMON], shellFg), [SOCK]).kind, "no-host");
  assert.equal(psTreeHibernationVerdict("", [SOCK]).kind, "no-host");
  // A pkill naming the socket under the daemon is not a second host.
  assert.equal(psTreeHibernationVerdict(ps(host, shellFg, [300, 100, 300, -1, "??", `pkill -f ${SOCK}`]), [SOCK]).kind,
    "host-children");
});

// --- the sweep over a fake host ------------------------------------------------------------------------------
const T0 = Date.parse("2026-10-30T08:00:00.000Z");

function fixture({ count = 1, hours = 1, ...over } = {}) {
  let clock = T0;
  const terminals = new Map();
  const add = (id, extra = {}) => {
    const session = {
      id, host: "ptyhost", ptyProcess: {}, clients: new Set(), createdAt: new Date(T0 - 10 * 3_600_000).toISOString(),
      lastViewedAt: T0 - 5 * 3_600_000, lastOutputAt: T0 - 5 * 3_600_000, shellInputAt: null,
      activity: { state: "idle" }, agentRecoveryState: "none", ...extra,
    };
    terminals.set(id, session);
    return session;
  };
  for (let i = 0; i < count; i += 1) add(`t${i}`, { lastViewedAt: T0 - (5 + i) * 3_600_000, lastOutputAt: T0 - (5 + i) * 3_600_000 });
  const calls = { ps: 0, hibernate: [], every: [], wake: [], armed: [], changes: [] };
  const trees = new Map(); // id -> extra ps rows under its shell
  const sampleProcesses = async () => {
    calls.ps += 1;
    const rows = [];
    for (const [id, session] of terminals) {
      if (session.hibernatedAt) continue;
      const n = Number(id.slice(1)) * 10 + 1000;
      const tty = `ttys${n}`; // each terminal its own pty
      rows.push([n, 1, n, -1, "??", `node ptyhost.js --sock /tmp/fx/${id}.sock`]);
      const extra = trees.get(id) || [];
      rows.push([n + 1, n, n + 1, extra.length ? n + 2 : n + 1, tty, "-zsh"]);
      for (const row of extra) rows.push([n + 2, n + 1, n + 2, n + 2, tty, row]);
    }
    return ps(...rows);
  };
  const fakeHost = {
    hostSocketForms: (id) => [`/tmp/fx/${id}.sock`],
    async hibernateTerminalSession(id, { guard, mark } = {}) {
      const session = terminals.get(id);
      if (over.beforeGuard) over.beforeGuard(session);
      if (guard && !guard(session)) return false;
      session.hibernation = mark ? mark(session) : null;
      session.hibernatedAt = new Date(clock).toISOString();
      calls.hibernate.push(id);
      if (over.afterStamp) over.afterStamp(session, terminals); // while the old daemon ends
      return true;
    },
    wakeTerminalSession(id) {
      const session = terminals.get(id);
      if (!session?.hibernatedAt) return false;
      session.hibernatedAt = null;
      session.hibernation = null;
      calls.wake.push(id);
      return true;
    },
  };
  const service = createIdleHibernation({
    hours,
    terminals,
    host: fakeHost,
    isReviewTerminal: (session) => session.purpose === "review",
    resumeSpec: (session) => session.agentResume || null,
    resumeOk: (session) => session.resumable !== false,
    armResume: (session, agent) => calls.armed.push([session.id, agent]),
    sampleProcesses,
    onChange: (session, what) => calls.changes.push([session.id, what]),
    lifecycle: { every: (...args) => { calls.every.push(args); return () => {}; } },
    log: { info() {}, debug() {}, warn() {} },
    now: () => clock,
    ...over.opts,
  });
  return { service, terminals, add, calls, trees, tick: (ms) => { clock += ms; } };
}

test("off at 0 hours: start registers nothing and a sweep runs no ps", async () => {
  const { service, calls } = fixture({ hours: 0, count: 3 });
  assert.equal(service.enabled, false);
  service.start();
  await new Promise((resolve) => setImmediate(resolve));
  await service.sweep();
  assert.deepEqual(calls.every, []);
  assert.equal(calls.ps, 0);
  assert.deepEqual(calls.hibernate, []);
});

test("timings: the seam counts in probe mode only, with the hours set", () => {
  assert.deepEqual(idleTimings({ hours: 2 }), { quietMs: 7_200_000, sweepMs: 300_000 });
  assert.deepEqual(idleTimings({ hours: 2, testMs: 1500 }), { quietMs: 7_200_000, sweepMs: 300_000 });
  assert.deepEqual(idleTimings({ hours: 2, testMs: 1500, probe: true }), { quietMs: 1500, sweepMs: 375 });
  assert.equal(idleTimings({ hours: 0, testMs: 1500, probe: true }), null);
});

test("on: start waits for the restore, then one 5-minute every()", async () => {
  const { service, calls } = fixture({ hours: 3 });
  service.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.every.length, 1);
  assert.equal(calls.every[0][0], "idle hibernation");
  assert.equal(calls.every[0][1], 300_000);
});

test("a sweep hibernates at most 4, oldest first, from one ps", async () => {
  const { service, calls } = fixture({ count: 6 });
  await service.sweep();
  assert.equal(calls.hibernate.length, MAX_PER_SWEEP);
  assert.deepEqual(calls.hibernate, ["t5", "t4", "t3", "t2"]);
  assert.equal(calls.ps, 1);
  assert.deepEqual(calls.changes.map(([, what]) => what), ["hibernated", "hibernated", "hibernated", "hibernated"]);
  await service.sweep();
  assert.deepEqual(calls.hibernate.slice(4), ["t1", "t0"]);
});

test("no candidate, no ps: viewers, recent use, busy agents and review terminals stay", async () => {
  const { service, terminals, calls } = fixture({ count: 0 });
  const base = { host: "ptyhost", ptyProcess: {}, createdAt: new Date(T0 - 9e7).toISOString(), lastViewedAt: 0, lastOutputAt: 0,
    activity: { state: "idle" } };
  terminals.set("v", { ...base, id: "v", clients: new Set([{}]) });
  terminals.set("o", { ...base, id: "o", clients: new Set(), lastOutputAt: T0 - 60_000 });
  terminals.set("i", { ...base, id: "i", clients: new Set(), shellInputAt: T0 - 60_000 });
  terminals.set("r", { ...base, id: "r", clients: new Set(), activity: { state: "running" } });
  terminals.set("s", { ...base, id: "s", clients: new Set(), activity: { state: "finished", stop: { kind: "api" } } });
  terminals.set("p", { ...base, id: "p", clients: new Set(), purpose: "review" });
  terminals.set("d", { ...base, id: "d", clients: new Set(), host: "dtach" });
  terminals.set("n", { ...base, id: "n", clients: new Set(), aiSession: { kind: "codex" } });
  terminals.set("l", { ...base, id: "l", clients: new Set(), agentRecoveryState: "launching" });
  await service.sweep();
  assert.equal(calls.ps, 0);
  assert.deepEqual(calls.hibernate, []);
});

test("kept verdicts go last: ineligible old terminals never starve newer eligible ones", async () => {
  const count = MAX_VETS_PER_SWEEP + MAX_PER_SWEEP;
  const ineligible = (id) => Number(id.slice(1)) >= MAX_PER_SWEEP; // the 16 oldest, t4..t19
  const vets = [];
  const verdictOf = (_output, forms) => {
    const id = /\/(t\d+)\.sock$/.exec(forms[0])[1];
    vets.push(id);
    return ineligible(id) ? { ok: false, kind: "job", detail: "fx-helper" } : { ok: true, kind: "shell" };
  };
  const { service, terminals, calls } = fixture({ count, opts: { verdictOf } });
  await service.sweep();
  assert.deepEqual(calls.hibernate, []);
  assert.equal(vets.length, MAX_VETS_PER_SWEEP);
  await service.sweep();
  assert.deepEqual(calls.hibernate, ["t3", "t2", "t1", "t0"]);
  // Touching a kept terminal moves its idleSince: it is judged again ahead of
  // the ones still kept, which follow least recently vetted first.
  vets.length = 0;
  terminals.get("t19").lastOutputAt = T0 - 2 * 3_600_000;
  await service.sweep();
  assert.deepEqual(vets.slice(0, 3), ["t19", "t5", "t6"]);
  assert.equal(vets.length, MAX_VETS_PER_SWEEP);
});

test("a job keeps a terminal; the guard refuses use after the sample", async () => {
  const { service, calls, trees } = fixture({ count: 2 });
  trees.set("t1", ["sleep 600"]);
  await service.sweep();
  assert.deepEqual(calls.hibernate, ["t0"]);
  const guarded = fixture({ count: 1, beforeGuard: (session) => session.clients.add({}) });
  await guarded.service.sweep();
  assert.deepEqual(guarded.calls.hibernate, []);
  const typed = fixture({ count: 1, beforeGuard: (session) => { session.shellInputAt = T0 + 5; } });
  await typed.service.sweep();
  assert.deepEqual(typed.calls.hibernate, []);
});

test("an agent with a resumable spec hibernates and is marked; one that cannot resume stays", async () => {
  const spec = { provider: "codex", sessionId: "11111111-1111-4111-8111-111111111111", foregroundActive: true };
  const { service, terminals, calls, trees } = fixture({ count: 2 });
  for (const id of ["t0", "t1"]) {
    Object.assign(terminals.get(id), { aiSession: { kind: "codex" }, agentResume: spec, activity: { state: "finished" } });
    trees.set(id, ["codex"]);
  }
  terminals.get("t1").resumable = false;
  await service.sweep();
  assert.deepEqual(calls.hibernate, ["t0"]);
  assert.deepEqual(terminals.get("t0").hibernation.agent, { provider: "codex", sessionId: spec.sessionId });
  assert.equal(terminals.get("t0").hibernation.by, "idle");
  assert.equal(terminals.get("t0").hibernation.idleSince, new Date(T0 - 5 * 3_600_000).toISOString());
});

test("the user's Hibernate: state and ps rules, no idle rule; Wake re-arms the recorded agent", async () => {
  const spec = { provider: "codex", sessionId: "11111111-1111-4111-8111-111111111111", foregroundActive: true };
  const { service, terminals, calls, trees, add } = fixture({ hours: 0, count: 0 });
  add("u0", { lastOutputAt: T0 - 1000, clients: new Set([{}]) });
  add("u1");
  trees.set("u1", ["sleep 600"]);
  add("u2", { purpose: "review" });
  add("u3", { aiSession: { kind: "codex" }, agentResume: spec, activity: { state: "running" } });
  add("u4", { aiSession: { kind: "codex" }, agentResume: spec, activity: { state: "idle" } });
  trees.set("u4", ["codex"]);
  const ok = await service.hibernateByUser("u0");
  assert.equal(ok.status, 200);
  assert.equal(terminals.get("u0").hibernation.by, "user");
  const busy = await service.hibernateByUser("u1");
  assert.deepEqual([busy.status, busy.code], [409, "busy"]);
  assert.match(busy.error, /sleep 600/);
  assert.deepEqual(await service.hibernateByUser("u2").then((r) => [r.status, r.code]), [409, "review"]);
  assert.deepEqual(await service.hibernateByUser("u3").then((r) => [r.status, r.code]), [409, "agent-busy"]);
  assert.deepEqual(await service.hibernateByUser("u0").then((r) => [r.status, r.code]), [409, "hibernated"]);
  assert.deepEqual(await service.hibernateByUser("nope").then((r) => [r.status, r.code]), [404, "not-found"]);
  assert.equal((await service.hibernateByUser("u4")).status, 200);

  const answer = async (id) => {
    const result = await service.wake(id);
    return [result.status, result.code];
  };
  assert.deepEqual(await answer("u1"), [409, "not-hibernated"]);
  terminals.get("u2").hibernatedAt = "2026-10-30T07:00:00.000Z";
  assert.deepEqual(await answer("u2"), [409, "review"]);
  assert.equal((await service.wake("missing")).status, 404);
  assert.equal((await service.wake("u0")).status, 200);
  assert.deepEqual(calls.armed, []);
  assert.equal((await service.wake("u4")).status, 200);
  assert.deepEqual(calls.armed, [["u4", { provider: "codex", sessionId: spec.sessionId }]]);
  assert.deepEqual(calls.wake, ["u0", "u4"]);
});

test("a wake while the hibernation still ends the old daemon waits for that end", async () => {
  const { service, terminals, calls, add } = fixture({ hours: 0, count: 0 });
  const session = add("w0", { hibernatedAt: "2026-10-30T07:59:00.000Z" });
  let ended;
  session.hibernating = new Promise((resolve) => { ended = resolve; });
  let answered = null;
  const pending = service.wake("w0").then((result) => { answered = result; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, null);
  assert.deepEqual(calls.wake, []);
  session.hibernating = null;
  ended();
  await pending;
  assert.equal(answered.status, 200);
  assert.deepEqual(calls.wake, ["w0"]);
  // Closed meanwhile: 404, nothing woken.
  const closing = add("w1", { hibernatedAt: "2026-10-30T07:59:00.000Z" });
  let closed;
  closing.hibernating = new Promise((resolve) => { closed = resolve; });
  const gone = service.wake("w1");
  terminals.delete("w1");
  closing.hibernating = null;
  closed();
  assert.equal((await gone).status, 404);
  assert.deepEqual(calls.wake, ["w0"]);
});

test("closed while the hibernation still ends its daemon: the Hibernate is 404, the sweep reports nothing", async () => {
  const close = (session, terminals) => {
    session.closed = true;
    terminals.delete(session.id);
  };
  const user = fixture({ hours: 0, count: 1, afterStamp: close });
  const answer = await user.service.hibernateByUser("t0");
  assert.deepEqual([answer.status, answer.code, answer.session], [404, "not-found", undefined]);
  assert.deepEqual(user.calls.hibernate, ["t0"]);
  assert.deepEqual(user.calls.changes, []);
  const lines = [];
  const swept = fixture({ count: 2, afterStamp: (session, terminals) => { if (session.id === "t1") close(session, terminals); },
    opts: { log: { info: (line) => lines.push(line), debug() {}, warn() {} } } });
  await swept.service.sweep();
  assert.deepEqual(swept.calls.hibernate, ["t1", "t0"]);
  assert.deepEqual(swept.calls.changes, [["t0", "hibernated"]]);
  assert.equal(swept.service.stats().hibernated, 1);
  assert.equal(lines.filter((line) => /\[hibernate\] idle t1/.test(line)).length, 0);
  assert.equal(lines.filter((line) => /\[hibernate\] idle t0/.test(line)).length, 1);
});

test("stateBlocker: an agent without a resumable spec is not-resumable", () => {
  const base = { host: "ptyhost", ptyProcess: {}, activity: { state: "idle" } };
  assert.equal(stateBlocker({ ...base, aiSession: { kind: "claude" } }).code, "not-resumable");
  assert.deepEqual(stateBlocker(base), { expected: null });
  const spec = { provider: "claude", sessionId: "22222222-2222-4222-8222-222222222222", foregroundActive: true };
  assert.deepEqual(stateBlocker({ ...base, agentResume: spec }, { resumeSpec: (s) => s.agentResume }), { expected: "claude" });
});

// --- caps ----------------------------------------------------------------------------------------------------
test("caps at 0: nothing counted or posted, no 429; boot only resolves a card left from before", () => {
  let counted = 0;
  const posts = [];
  const cleared = [];
  const caps = createTerminalCaps({ softCap: 0, hardCap: 0, count: () => { counted += 1; return 999; },
    reportSystem: (card) => posts.push(card), clearSystem: (key) => cleared.push(key) });
  caps.boot();
  assert.deepEqual(cleared, [SOFT_CAP_KEY]);
  caps.recount();
  caps.recount();
  assert.equal(caps.refuseCreate(), null);
  assert.equal(counted, 0);
  assert.deepEqual(posts, []);
  assert.deepEqual(cleared, [SOFT_CAP_KEY]);
});

test("soft cap: boot never alerts; one card per crossing; back under resolves it", () => {
  let n = 4;
  const posts = [];
  const cleared = [];
  const caps = createTerminalCaps({ softCap: 3, count: () => n, reportSystem: (card) => posts.push(card),
    clearSystem: (key) => cleared.push(key) });
  caps.boot();
  assert.deepEqual(posts, []);
  n = 5;
  caps.recount();
  assert.deepEqual(posts, []);
  n = 3;
  caps.recount();
  assert.deepEqual(cleared, [SOFT_CAP_KEY]);
  n = 4;
  caps.recount();
  n = 5;
  caps.recount();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], {
    type: SOFT_CAP_KEY, key: SOFT_CAP_KEY, priority: "fyi", title: "More than 3 terminals are open",
    body: "Each keeps its shell, agent and tool servers running. Close or hibernate the ones you're done with in Settings › Resources.",
  });
});

test("hard cap: the exact 429 at the cap, nothing below it", () => {
  let n = 2;
  const caps = createTerminalCaps({ hardCap: 3, count: () => n });
  assert.equal(caps.refuseCreate(), null);
  n = 3;
  assert.deepEqual(caps.refuseCreate(), {
    status: 429,
    body: {
      ok: false, code: "terminal-cap",
      error: "3 terminals are open, the most this server allows (SCRIPTORIUM_TERMINAL_HARD_CAP). Close or hibernate one first.",
    },
  });
});
