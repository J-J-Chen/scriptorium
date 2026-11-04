// Real-server probe for the ptyhost protocol range and the host-blocked state
// (phase 5 increment 5.12; src/server/terminals/host-protocol.js). One isolated
// server (bootProbeServer) on its own temp state dir, three boots:
//
// 1. No seam: terminals A and B are created (both daemons speak v1) and print
//    a history line each. The server stops (SIGTERM: daemons survive), then
//    B's daemon is SIGKILLed (a reboot's half), so B's next view respawns it.
// 2. SCRIPTORIUM_TEST_PTYHOST_HELLO_V=99: B's viewer respawns its daemon with
//    `--test-hello-v 99` (under this probe's state dir), which the server
//    blocks:
//    - the viewer gets {type:"host-blocked", daemonVersion:99, supported:[1,1]},
//      its replay still renders B's history (the disk snapshot), the v99 daemon
//      runs and keeps appending to B's transcript (its fresh shell's prompt);
//    - input and a key each get an immediate input-refused (host-blocked) and
//      the socket stays open: 100 KiB of input past a 64 KiB pending cap is
//      refused frame by frame, never closed with 1013, never reaches the pty;
//    - a later connect's `ready` carries hostBlocked and hostProtocol 99;
//      GET /api/terminals and /api/diagnostics carry hostProtocol for B only;
//    - one fyi system card names B's protocol and "a version supporting v99";
//    - A (v1) is unaffected: no hostBlocked, input round-trips, no seam flag;
//    - the preflight CLI (`node restart-preflight.js <root>` with this state
//      dir and port) passes with one "running terminals" warning naming B;
//      pointed at a state dir with no api-token.header it passes silently.
// 3. A restart (seam unset): the boot restore re-blocks B's live v99 daemon
//    before any viewer (the first connect's `ready` says so), the card is the
//    same card (the store's dedupe: same seq); DELETE ends B's daemon (no
//    protocol needed) and resolves the card; A still works.
// Pure checks, the negative self-test of the range rule: the literal
// `v === 1` refuses an in-range v2 of a widened [1, 2] that
// hostProtocolSupported accepts, and a source tripwire keeps terminal-host.js
// on the range at both sites (no literal), so a revert to the literal fails
// here; plus the preflight's regex read of a target's range and its warning.
//
// Teardown: harness.shutdown() (DELETE every terminal, then pkill -f of the
// state dir: every daemon, the v99 one included, names it in argv) and
// the scratch dir, a reaped tmpDir.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootProbeServer,
  captureReplay,
  check,
  connectTerminal,
  finish,
  mergeEnv,
  renderThrough,
  requireNeeds,
  sleep,
  tmpDir,
} from "./probe-lib.mjs";
import { hostBlockedCardContent, hostProtocolSupported } from "../src/server/terminals/host-protocol.js";
import { hostProtocolWarnings, readTargetHostProtocols } from "../restart-preflight.js";
import { PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION } from "../ptyhost-protocol.js";

requireNeeds(["zsh"]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPPORTED = [PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION];
const scratch = tmpDir("ptyhost-version", { reap: true });

async function until(fn, label, timeoutMs = 8000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await sleep(intervalMs);
  }
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
const argvOf = (pid) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  } catch {
    return "";
  }
};

// --- pure: the range rule and its negative self-test --------------------------
{
  const literal = (v) => v === 1; // the check before 5.12
  check("range: v1 is accepted by [1, 1], and so by the literal", hostProtocolSupported(1, [1, 1]) && literal(1));
  check("range: v99, v0, a fraction, a string, null and a missing v are refused",
    ![99, 0, 1.5, "1", null, undefined].some((v) => hostProtocolSupported(v, [1, 1])));
  check("negative self-test: in a widened [1, 2] the range accepts v2 where the literal refuses it",
    hostProtocolSupported(2, [1, 2]) && !literal(2) && !hostProtocolSupported(3, [1, 2]));
  check("this tree's range is [1, 1] (MIN beside the version, additive)", SUPPORTED[0] === 1 && SUPPORTED[1] === 1);
  const host = fs.readFileSync(path.join(ROOT, "terminal-host.js"), "utf8");
  check("tripwire: terminal-host.js has no literal protocol check left", !/hello\??\.v\s*[!=]==?\s*\d/.test(host));
  check("tripwire: both HELLO sites go through hostProtocolSupported(…, SUPPORTED_HOST_PROTOCOLS)",
    (host.match(/hostProtocolSupported\([^)]*hello\??\.v, SUPPORTED_HOST_PROTOCOLS\)/g) || []).length === 2 &&
    /SUPPORTED_HOST_PROTOCOLS = Object\.freeze\(\[PTYHOST_MIN_COMPATIBLE, PTYHOST_PROTOCOL_VERSION\]\)/.test(host));
  check("tripwire: the HELLO-v seam is read only on a probe instance off the default state dir",
    /PTYHOST_TEST_HELLO_V = INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR \? readRow\("test\.ptyhostHelloV"\)/.test(host));
  const daemon = fs.readFileSync(path.join(ROOT, "ptyhost.js"), "utf8");
  check("tripwire: a daemon without --test-hello-v reports PTYHOST_PROTOCOL_VERSION",
    /HELLO_VERSION = \/\^\\d\+\$\/\.test\(args\["test-hello-v"\] \?\? ""\) \? Number\(args\["test-hello-v"\]\) : PTYHOST_PROTOCOL_VERSION;/.test(daemon) &&
    /v: HELLO_VERSION,/.test(daemon));
  // The preflight's regex read of a target tree, and its warning.
  const tree = (name, text) => {
    const dir = path.join(scratch, name);
    fs.mkdirSync(dir, { recursive: true });
    if (text !== null) fs.writeFileSync(path.join(dir, "ptyhost-protocol.js"), text);
    return dir;
  };
  check("preflight: this tree reads as [1, 1]", JSON.stringify(readTargetHostProtocols(ROOT)) === "[1,1]");
  check("preflight: a tree from before 5.12 (no MIN) reads as [v, v]",
    JSON.stringify(readTargetHostProtocols(tree("pre", "export const PTYHOST_PROTOCOL_VERSION = 3;\n"))) === "[3,3]");
  check("preflight: a widened tree reads as [MIN, CURRENT]", JSON.stringify(readTargetHostProtocols(
    tree("wide", "export const PTYHOST_PROTOCOL_VERSION = 4;\nexport const PTYHOST_MIN_COMPATIBLE = 2;\n"))) === "[2,4]");
  check("preflight: no protocol file reads as no range", readTargetHostProtocols(tree("none", null)) === null);
  const rows = [{ id: "aaaaaaaa-0000", hostProtocol: 99 }, { id: "bbbbbbbb-0000", hostProtocol: 1 }];
  const warned = hostProtocolWarnings(rows, [1, 1]);
  check("preflight: one warning names only the session outside the range",
    warned.length === 1 && /aaaaaaaa \(v99\)/.test(warned[0]) && !/bbbbbbbb/.test(warned[0]), JSON.stringify(warned));
  check("preflight: a target whose range admits it warns nothing; no range or no rows warns nothing",
    !hostProtocolWarnings(rows, [1, 99]).length && !hostProtocolWarnings(rows, null).length && !hostProtocolWarnings([], [1, 1]).length);
  const card = hostBlockedCardContent([{ label: "probe › shell", hostProtocol: 99 }], [1, 1]);
  check("card text: protocol vN and a version supporting vN",
    /protocol v99/.test(card.body) && /a version supporting v99/.test(card.body) && /Still running and capturing/.test(card.body), card.body);
}

// --- the real server -----------------------------------------------------------
let harness = null;
const viewers = [];
const watch = (client) => {
  viewers.push(client);
  client.closeCode = null;
  client.ws.on("close", (code) => {
    client.closeCode = code;
  });
  return client;
};
try {
  harness = await bootProbeServer({ env: { REPORT_VIEWER_NOTIF_OS: "0", SCRIPTORIUM_PTYHOST_PENDING_INPUT_BYTES: "65536" } });
  const base = () => `http://127.0.0.1:${harness.port}`;
  const stateDir = harness.stateDir;
  const getJson = async (route) => {
    const response = await fetch(`${base()}${route}`);
    return response.ok ? response.json() : null;
  };
  const summaryOf = async (id) => ((await getJson("/api/terminals"))?.terminals || []).find((row) => row.id === id) || null;
  const pidOf = (id) => {
    try {
      return Number(JSON.parse(fs.readFileSync(path.join(stateDir, "ptyhost", `${id}.pid.json`), "utf8")).pid) || 0;
    } catch {
      return 0;
    }
  };
  const transcriptOf = (id) => {
    try {
      return fs.readFileSync(path.join(stateDir, "transcripts", `${id}.log`), "utf8");
    } catch {
      return "";
    }
  };
  const card = async () =>
    ((await getJson("/api/notifications?source=system"))?.notifications || []).find((n) => n.id === "system:ptyhost-host-blocked") || null;
  const typed = async (id, command, expect) => {
    const client = watch(await connectTerminal(harness.port, id));
    await captureReplay(client);
    client.send(`${command}\r`);
    await client.waitFor(expect, 8000);
    client.close();
    return client;
  };

  // Boot 1: two v1 terminals with history.
  const a = await harness.createTerminal();
  const b = await harness.createTerminal();
  await typed(a.id, "echo A-ONE-$((40+2))", /A-ONE-42/);
  await typed(b.id, "echo B-HIST-$((300+33))", /B-HIST-333/);
  const firstB = pidOf(b.id);
  const firstA = pidOf(a.id);
  check("boot 1: both daemons run without the seam flag",
    firstA > 0 && firstB > 0 && !argvOf(firstA).includes("--test-hello-v") && !argvOf(firstB).includes("--test-hello-v"));
  await harness.stop();
  process.kill(firstB, "SIGKILL");
  await until(() => !pidAlive(firstB), "B's daemon gone", 5000);
  const bytesBefore = Buffer.byteLength(transcriptOf(b.id));

  // Boot 2: new daemons report v99.
  await harness.start({ SCRIPTORIUM_TEST_PTYHOST_HELLO_V: "99" });
  check("boot 2: A's summary has no hostProtocol", !Object.hasOwn((await summaryOf(a.id)) || { hostProtocol: 1 }, "hostProtocol"));
  const vb1 = watch(await connectTerminal(harness.port, b.id));
  const frame = await until(() => vb1.allMessages.find((m) => m.type === "host-blocked"), "the host-blocked frame", 12000);
  check("blocked: the viewer gets host-blocked {daemonVersion: 99, supported: [1, 1]}",
    frame.daemonVersion === 99 && JSON.stringify(frame.supported) === "[1,1]", JSON.stringify(frame));
  const { replay } = await captureReplay(vb1);
  check("blocked: the replay is the disk snapshot (B's history renders)", (await renderThrough(replay)).text.includes("B-HIST-333"));
  const v99 = await until(() => {
    const pid = pidOf(b.id);
    return pid && pid !== firstB && pidAlive(pid) ? pid : 0;
  }, "B's v99 daemon", 8000);
  const v99Argv = argvOf(v99);
  check("blocked: the respawned daemon runs with --test-hello-v 99 under this state dir",
    v99Argv.includes("--test-hello-v 99") && v99Argv.includes(stateDir), v99Argv.slice(0, 200));
  await until(() => Buffer.byteLength(transcriptOf(b.id)) > bytesBefore, "B's transcript grows (the v99 daemon captures)", 8000);
  check("blocked: still capturing (the v99 daemon appended its shell's output to B's transcript)", true);

  const refusals = () => vb1.allMessages.filter((m) => m.type === "input-refused");
  const sentAt = Date.now();
  vb1.send("echo SHOULD-NOT-$((1+1))\r");
  await until(() => refusals().length >= 1, "input-refused for input", 2000, 20);
  const refusedMs = Date.now() - sentAt;
  vb1.ws.send(JSON.stringify({ type: "key", key: "shift-enter" }));
  await until(() => refusals().length >= 2, "input-refused for a key", 2000, 20);
  check("input: input and a key each get an immediate input-refused (host-blocked)",
    refusals().slice(0, 2).every((m) => m.reason === "host-blocked") && refusedMs < 1500, `${refusedMs}ms`);
  const chunk = "x".repeat(5 * 1024);
  for (let i = 0; i < 20; i += 1) vb1.send(chunk);
  await until(() => refusals().length >= 22, "every flooded frame refused", 4000, 20);
  await sleep(500);
  check("input: 100 KiB past a 64 KiB pending cap is refused frame by frame and the socket stays open (no 1013)",
    vb1.closeCode === null && vb1.ws.readyState === 1, `close=${vb1.closeCode}`);
  check("input: nothing typed reached the pty", !transcriptOf(b.id).includes("SHOULD-NOT") && !transcriptOf(b.id).includes(chunk.slice(0, 64)));

  const vb2 = watch(await connectTerminal(harness.port, b.id));
  await until(() => vb2.ready, "the second viewer's ready");
  check("ready: a later connect carries hostBlocked and the summary's hostProtocol",
    vb2.ready.hostBlocked?.daemonVersion === 99 && JSON.stringify(vb2.ready.hostBlocked?.supported) === "[1,1]" &&
      vb2.ready.terminal?.hostProtocol === 99, JSON.stringify(vb2.ready.hostBlocked));
  check("ready: its replay renders B's history", (await renderThrough((await captureReplay(vb2)).replay)).text.includes("B-HIST-333"));
  const sb = await summaryOf(b.id);
  const sa = await summaryOf(a.id);
  check("GET /api/terminals: hostProtocol 99 on B (alive), none on A",
    sb?.hostProtocol === 99 && sb?.alive === true && sa && !Object.hasOwn(sa, "hostProtocol"));
  const diagnostics = await getJson("/api/diagnostics");
  const dRow = (id) => (diagnostics?.terminals || []).find((row) => row.id === id);
  check("GET /api/diagnostics: hostProtocol 99 on B's row, none on A's",
    dRow(b.id)?.hostProtocol === 99 && dRow(a.id) && !Object.hasOwn(dRow(a.id), "hostProtocol") && dRow(b.id)?.mirror?.state === "blocked");
  const posted = await until(card, "the host-blocked system card", 5000);
  check("card: one fyi system card names protocol v99 and a version supporting v99",
    posted.priority === "fyi" && posted.state !== "resolved-upstream" && /different version/.test(posted.title) &&
      /protocol v99/.test(posted.body) && /a version supporting v99/.test(posted.body), JSON.stringify(posted).slice(0, 300));

  // A (v1) is unaffected.
  const va = watch(await connectTerminal(harness.port, a.id));
  await until(() => va.ready, "A's ready");
  check("v1: A's ready has no hostBlocked", !Object.hasOwn(va.ready, "hostBlocked"));
  await captureReplay(va);
  va.send("echo A-TWO-$((50+5))\r");
  await va.waitFor(/A-TWO-55/, 8000);
  check("v1: A's input round-trips and it got no input-refused", !va.allMessages.some((m) => m.type === "input-refused"));
  va.close();

  // The preflight CLI against this server, then with no token file.
  const cliEnv = (dir) => mergeEnv(process.env, { SCRIPTORIUM_STATE_DIR: dir, PORT: String(harness.port), SCRIPTORIUM_MODE: "probe" });
  const runCli = (dir) => spawnSync(process.execPath, [path.join(ROOT, "restart-preflight.js"), ROOT],
    { cwd: ROOT, env: cliEnv(dir), encoding: "utf8", timeout: 120000 });
  const tokenFile = fs.existsSync(path.join(stateDir, "api-token.header"));
  const warn = runCli(stateDir);
  const warnLines = warn.stderr.split("\n").filter((line) => line.startsWith("Preflight warning: running terminals: "));
  check("preflight CLI: passes (exit 0) with one running-terminals warning naming B (v99)",
    tokenFile && warn.status === 0 && /Preflight passed for /.test(warn.stdout) && warnLines.length === 1 &&
      warnLines[0].includes(`${b.id.slice(0, 8)} (v99)`) && !warnLines[0].includes(a.id.slice(0, 8)),
    `token=${tokenFile} status=${warn.status} ${warn.stderr.slice(-400)}`);
  const emptyState = path.join(scratch, "no-token-state");
  fs.mkdirSync(emptyState, { recursive: true });
  const silent = runCli(emptyState);
  check("preflight CLI: with no api-token.header it passes with no running-terminals warning",
    silent.status === 0 && /Preflight passed for /.test(silent.stdout) && !/running terminals/.test(silent.stderr),
    `status=${silent.status} ${silent.stderr.slice(-300)}`);

  for (const client of viewers) client.close();
  const cardSeq = (await card())?.seq ?? null;

  // Boot 3: the restore re-blocks the live v99 daemon before any viewer.
  await harness.restart();
  await until(async () => (await summaryOf(b.id))?.hostProtocol === 99, "B re-blocked by the boot restore", 12000);
  const vb3 = watch(await connectTerminal(harness.port, b.id));
  await until(() => vb3.ready, "B's ready after the restart");
  check("restart: the first connect's ready already carries hostBlocked (blocked at restore)",
    vb3.ready.hostBlocked?.daemonVersion === 99);
  check("restart: the same v99 daemon still runs", pidAlive(v99) && pidOf(b.id) === v99);
  await sleep(1000);
  const again = await card();
  check("restart: the card is the same card (same seq, still active)",
    again && again.state !== "resolved-upstream" && (again.seq ?? null) === cardSeq, `seq ${cardSeq} -> ${again?.seq}`);
  vb3.close();
  const deleted = await fetch(`${base()}/api/terminals/${b.id}`, { method: "DELETE" });
  check("end session: DELETE /api/terminals/:id answers 204", deleted.status === 204);
  await until(() => !pidAlive(v99), "the v99 daemon ended", 5000);
  check("end session: the v99 daemon is gone", !pidAlive(v99));
  const resolved = await until(async () => {
    const now = await card();
    return !now || now.state === "resolved-upstream" ? { now } : null;
  }, "the card resolved", 5000);
  check("card: resolved once no blocked session remains", Boolean(resolved));
  await typed(a.id, "echo A-THREE-$((60+6))", /A-THREE-66/);
  check("v1: A still works after the restart", true);
} catch (error) {
  check("probe-ptyhost-version ran to completion", false, error.stack || String(error));
  if (harness) console.error(harness.logs().slice(-3000));
} finally {
  for (const client of viewers) client.close();
  if (harness) await harness.shutdown().catch(() => {});
}

finish("probe-ptyhost-version");
