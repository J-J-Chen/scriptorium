// probe-process-errors.mjs — the error policy end to end (src/server/core/errors.js,
// phase 4 increment 4.10, decision D14), through the process seams
// (src/server/test-seams/process.js). Standalone:
// `node scripts/probe-process-errors.mjs`.
//
// One isolated server (bootProbeServer; reaped on exit), booted five times on
// one state dir:
//  - without SCRIPTORIUM_TEST_PROCESS_SEAMS the seams are not mounted (404);
//  - with it, a seam POST that is not JSON answers 415, and an unhandled
//    rejection after listen is logged
//    (`ERROR [process] unhandledRejection (the server continues)`) and counted
//    in /api/diagnostics' `errors`, and the server keeps answering;
//  - with SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT too, the rejection left during
//    module load ends the boot: exit code 1, `reason=boot-rejection`;
//  - a thrown InvariantError, with a workspace created just before it (its
//    debounced save still pending), ends the process with exit code 1 through
//    the drained shutdown: `[shutdown] exit=… reason=invariant`, and
//    workspaces.json holds the workspace;
//  - an InvariantError that arrives as a rejection ends it the same way.
// The pure rules (a second fatal, a throwing shutdown) are
// test/unit/errors.test.mjs. Every exit is awaited on the child's 'close', so
// its last output is in the log before the checks read it.
import fsSync from "node:fs";
import path from "node:path";
import { bootProbeServer, check, finish, waitFor } from "./probe-lib.mjs";

const SEAMS = { SCRIPTORIUM_TEST_PROCESS_SEAMS: "1" };

const harness = await bootProbeServer();
const base = `http://127.0.0.1:${harness.port}`;

async function post(route, body = {}) {
  const res = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* a 404 page is not JSON */
  }
  return { status: res.status, json };
}

// Resolves with the child's exit code (null if it died on a signal) once its
// stdio has closed too; "timeout" after 10s.
function closeOf(proc) {
  const closed = (proc.exitCode !== null || proc.signalCode !== null)
    && (proc.stdout?.destroyed ?? true) && (proc.stderr?.destroyed ?? true);
  if (closed) return Promise.resolve(proc.exitCode);
  return Promise.race([
    new Promise((resolve) => proc.once("close", (code) => resolve(code))),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000).unref()),
  ]);
}

// The output of the current boot only: logBuffer spans every start().
function bootLog(mark) {
  return harness.logs().slice(mark);
}

async function fatalBoot(label, body) {
  const mark = harness.logs().length;
  await harness.start(SEAMS);
  const closed = closeOf(harness.proc);
  const name = `${label} ${Date.now().toString(36)}`;
  const created = await post("/api/workspaces/create", { name });
  check(`${label}: a workspace is created before the invariant`, created.status < 300 && created.json?.workspace?.id, JSON.stringify(created));
  const seam = await post("/api/_test/process/invariant", body);
  check(`${label}: the invariant seam answers 202 before it fires`, seam.status === 202 && seam.json?.ok === true, JSON.stringify(seam));
  const code = await closed;
  harness.proc = null;
  const log = bootLog(mark);
  check(`${label}: the process exits with code 1`, code === 1, `exit=${code}\n${log.slice(-1500)}`);
  check(
    `${label}: the shutdown line names reason=invariant`,
    /\[shutdown\] exit=\S+.* reason=invariant\b/.test(log),
    log.split("\n").filter((l) => l.includes("[shutdown]")).join("\n"),
  );
  check(`${label}: the invariant is logged at ERROR under [process]`, /ERROR \[process\] invariant: InvariantError: process test seam/.test(log));
  let stored = null;
  try {
    stored = JSON.parse(fsSync.readFileSync(path.join(harness.stateDir, "workspaces.json"), "utf8"));
  } catch (error) {
    stored = String(error);
  }
  const names = JSON.stringify(stored).includes(JSON.stringify(name));
  check(`${label}: the pending workspace save was flushed before exit`, names, JSON.stringify(stored).slice(0, 400));
}

try {
  // ---- boot 1: no flag, no seams ----
  {
    const reject = await post("/api/_test/process/reject");
    const invariant = await post("/api/_test/process/invariant");
    check("without the flag the seams are not mounted (404)", reject.status === 404 && invariant.status === 404, `${reject.status} ${invariant.status}`);
    const diag = await (await fetch(`${base}/api/diagnostics`)).json();
    check(
      "diagnostics carries the errors section at zero",
      diag?.errors?.unhandledRejections === 0 && diag.errors.uncaughtExceptions === 0 && diag.errors.invariants === 0
        && typeof diag.errors.swallowed === "object",
      JSON.stringify(diag?.errors),
    );
  }

  // ---- boot 2: a rejection after listen is logged and the server continues ----
  {
    const mark = harness.logs().length;
    await harness.restart(SEAMS);
    const proc = harness.proc;
    const plain = await fetch(`${base}/api/_test/process/invariant`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    check("a seam POST that is not JSON answers 415 and does nothing", plain.status === 415 && proc.exitCode === null, `status=${plain.status}`);
    const seam = await post("/api/_test/process/reject");
    check("the reject seam answers 202", seam.status === 202, JSON.stringify(seam));
    let logged = false;
    try {
      await waitFor(() => /ERROR \[process\] unhandledRejection \(the server continues\): Error: process test seam/.test(bootLog(mark)), {
        label: "the unhandledRejection line",
      });
      logged = true;
    } catch {
      /* reported below */
    }
    check("the rejection is logged at ERROR with its stack", logged, bootLog(mark).slice(-1500));
    const config = await fetch(`${base}/api/config`);
    check("the server still answers after the rejection", config.status === 200 && proc.exitCode === null, `status=${config.status} exit=${proc.exitCode}`);
    const diag = await (await fetch(`${base}/api/diagnostics`)).json();
    check("diagnostics counts the rejection", diag?.errors?.unhandledRejections === 1, JSON.stringify(diag?.errors));
    await harness.stop();
  }

  // ---- boots 3 and 4: an InvariantError is fatal on either channel ----
  await fatalBoot("thrown", {});
  await fatalBoot("rejected", { via: "reject" });

  // ---- boot 5: a rejection during module load ends the boot ----
  {
    const mark = harness.logs().length;
    let served = true;
    try {
      await harness.start({ ...SEAMS, SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT: "1" });
    } catch {
      served = false;
    }
    const code = await closeOf(harness.proc);
    harness.proc = null;
    const log = bootLog(mark);
    check("a boot rejection: the boot never serves", !served, log.slice(-1500));
    check("a boot rejection: the process exits with code 1", code === 1, `exit=${code}`);
    check(
      "a boot rejection: logged at ERROR, the shutdown line names reason=boot-rejection",
      /ERROR \[process\] boot-rejection: Error: process test seam: a boot rejection/.test(log)
        && /\[shutdown\] exit=\S+.* reason=boot-rejection\b/.test(log),
      log.split("\n").filter((l) => /\[shutdown\]|\[process\]/.test(l)).join("\n"),
    );
  }
} catch (error) {
  check("the probe ran to the end", false, error?.stack || String(error));
} finally {
  await harness.shutdown();
}
finish("probe-process-errors");
