// scripts/probe-runner.mjs — pure probe: scripts/probe-run.mjs, the one probe
// runner, and the six legacy runners that wrap it (phase 5 increment 5.1).
//
// A fixture root in a temp dir holds copies of the real runner files
// (probe-run.mjs, probe-needs.mjs, probe-sweep.mjs, plugins-index.mjs, the six
// wrappers, probe-path.sh, run-probe.sh), the fixture probes from
// test/fixtures/runner/ (pass, fail, exit 77, hang, ignores SIGTERM, throws
// before finish, a node --test probe, and the batch helpers) under scripts/probe-fx-*.mjs, a
// fixture test/probes.json naming them, and a plugin `alpha` with a manifest.
// The checks: the PASS/FAIL/SKIP table (no ❌/✗ in it) and exits 0/1/2; a red
// probe never stops the run; --bail and PROBE_BAIL=1; an unmet need is a SKIP
// row and the probe never starts; an exit 77 is a SKIP row; a timeout is a FAIL
// that ends the probe's whole group (SIGKILL after the 5s grace for one that
// ignores SIGTERM) and sweeps the dirs it put in its PROBE_LEDGER (a detached
// daemon naming one dies, the dir goes); a SIGINT or SIGTERM to the runner
// reaches the running probe's group, prints the table so far and the runner
// dies BY that signal; a probe exiting 130 stops the run; --junit; --list; an
// unknown name exits 2 before anything runs; one host (4.14: a manifest
// `modes` field is invalid, the terminal suite runs each entry once, a
// leftover --modes ptyhost/both or MODES changes nothing, --modes dtach exits
// 2); short group names, a named probe of another tier with its note, the
// plugins group (a plugin id, --only); and PROBE_JOBS: overlap, one block per
// probe, rows in order, a probe red only beside others is a PASS row marked as
// such (its batch log kept, named, never printed), a browser-tier probe runs
// alone after the batch, serialSec launches first, nothing left in TMPDIR.
// Known flakes (5.3): a fixture probe tallying through the real probe-lib
// (fx-checks) fails a check test/known-flakes.json lists, runs once more and
// is a FLAKY row (no failure; --junit, --bail, the done line); a retry that
// fails too, an unlisted check beside it, a crash with no tally, or a listed
// check of another probe is a FAIL with no retry; under PROBE_JOBS the alone
// rerun is the retry, or earns one; an invalid list exits 2. PROBE_TIME_SCALE
// scales a probe's timeout (a bad value exits 2), and in probe-lib it triples
// waitFor's bound at 3 while sleep() keeps its own; finish() writes the tally.
// Then the real tree: no wrapper holds a probe array; `--list --suite terminal`
// and each group equal test/fixtures/runner/legacy-arrays.json (the arrays at
// the switch), and the unit tier is the legacy one with the documented moves
// (a name owned by a plugin not in this tree is excused: a published tree
// without cswap-accounts, 3.18).
// probe-run's GITHUB_STEP_SUMMARY table and probe-lib's PROBE_ARTIFACT_DIR
// failure artifacts (5.4) through fixture probes.
// node --test (5.5): a quoted glob entry runs every matching test file and no
// helper; --node-test <dir> writes per-check JUnit for nodeTest entries only;
// a failed check is a failed test; a probe holding a server past finish()
// exits by probe-lib's timer (~5 s); in the real tree the two glob entries sit
// in their tiers and each probe marked to run under node --test exits within
// NODE_TEST_EXIT_MS of its finish().
// Then probe_path (scripts/probe-path.sh) and scripts/run-probe.sh under every
// bash on this machine, and .github/workflows/ci.yml (it runs this tier: its
// plan job's script run under bash for each event and visibility; the
// quickstart job, and scripts/ci-quickstart.sh's README plan, guard and
// teardown functions, and on macOS its fresh-clone guard and whole runs
// against a fixture server, 1.15d) and nightly.yml (its coverage job and
// `only` input, 5.6).
// Run: node scripts/probe-runner.mjs (tier unit in test/probes.json).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, freePort, tmpDir } from "./probe-lib.mjs";
import { NEEDS } from "./probe-needs.mjs";
import { pathToFileURL } from "node:url";
import { knownFailures, loadEntries, readKnownFlakes, resolveProbeFile } from "./probe-run.mjs";

process.env.PROBE_QUIET ??= "1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "test", "fixtures", "runner");
const WRAPPERS = ["probe-unit.sh", "probe-all.sh", "probe-notif-all.sh", "probe-slack-all.sh", "probe-workspaces-all.sh", "probe-plugins-all.sh"];
const COPIED = ["probe-run.mjs", "probe-needs.mjs", "probe-sweep.mjs", "plugins-index.mjs", "probe-path.sh", "run-probe.sh", ...WRAPPERS];
const show = (...values) => JSON.stringify(values).slice(0, 1500);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The real path: macOS TMPDIR is under /var, a symlink to /private/var, and the
// probes report realpaths.
const tmp = fs.realpathSync(tmpDir("runner"));
const strays = [];
try {
  // ---------- the fixture root ----------
  const fx = path.join(tmp, "root");
  fs.mkdirSync(path.join(fx, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fx, "test"), { recursive: true });
  for (const file of COPIED) fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(fx, "scripts", file));
  for (const file of fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".mjs"))) {
    fs.copyFileSync(path.join(FIXTURES, file), path.join(fx, "scripts", `probe-fx-${file}`));
  }
  // node --test passes a probe no argv: node-test.mjs takes its plan from its name.
  for (const plan of ["pass", "fail", "hold"]) fs.copyFileSync(path.join(FIXTURES, "node-test.mjs"), path.join(fx, "scripts", `probe-fx-nt-${plan}.mjs`));
  fs.mkdirSync(path.join(fx, "plugins", "alpha", "probes"), { recursive: true });
  fs.writeFileSync(path.join(fx, "plugins", "alpha", "manifest.js"), 'export default { id: "alpha", probes: { unit: ["zz-unit"], integration: ["zz-integ"] } };\n');
  for (const name of ["zz-unit", "zz-integ", "owned-a"]) fs.copyFileSync(path.join(FIXTURES, "pass.mjs"), path.join(fx, "plugins", "alpha", "probes", `probe-${name}.mjs`));
  fs.copyFileSync(path.join(FIXTURES, "pass.mjs"), path.join(fx, "scripts", "probe-plugins-off.mjs"));
  const flakesFile = path.join(fx, "test", "known-flakes.json");
  const flakeList = [{ probe: "flk", check: "a known check", since: "2026-10-31", issue: "#fx-1", note: "the fixture's listed flake" }];
  fs.writeFileSync(flakesFile, `${JSON.stringify(flakeList, null, 2)}\n`);
  const p = (file, mark, extra = {}) => ({ tier: "unit", file: `fx-${file}`, args: [mark], ...extra });
  const probes = {
    "ok-a": p("pass", "ok-a"),
    "ok-b": p("pass", "ok-b"),
    "red": p("fail", "red"),
    "skips": p("skip", "skips"),
    "throws": { tier: "unit", file: "fx-throw" },
    "hangs": p("hang", "hangs", { timeoutSec: 1 }),
    "stubborn": p("ignore-term", "stubborn", { timeoutSec: 1 }),
    "daemon": { tier: "unit", file: "fx-daemon", timeoutSec: 1 },
    "needs-chrome": p("pass", "needs-chrome", { needs: ["chrome"] }),
    "leaker": { tier: "unit", file: "fx-leak" },
    "ctrl-c": { tier: "unit", file: "fx-interrupt" },
    "long": p("hang", "long", { timeoutSec: 30 }),
    "flip": { tier: "unit", file: "fx-attempt", args: ["flip", "hang-first"], timeoutSec: 1 },
    "integ": p("pass", "integ", { tier: "integration" }),
    "dual-a": p("pass", "dual-a", { tier: "terminal", terminalSuite: true }),
    "dual-b": p("pass", "dual-b", { tier: "terminal", terminalSuite: true }),
    "single": p("pass", "single", { tier: "unit", terminalSuite: true }),
    "notif-reconnect": p("pass", "notif-reconnect", { tier: "integration", group: "notif" }),
    "notif-dedupe": p("pass", "notif-dedupe", { tier: "integration", group: "notif" }),
    "plugins-off": { tier: "integration", group: "plugins", args: ["plugins-off"] },
    "par-a": { tier: "unit", file: "fx-track", args: ["par-a", "1"], group: "par" },
    "par-b": { tier: "unit", file: "fx-track", args: ["par-b", "1"], group: "par" },
    "par-c": { tier: "unit", file: "fx-track", args: ["par-c", "1"], group: "par" },
    "par-q1": { tier: "unit", file: "fx-track", args: ["par-q1", "0"], group: "par" },
    "par-q2": { tier: "unit", file: "fx-track", args: ["par-q2", "0"], group: "par" },
    "slow-first": { tier: "unit", file: "fx-track", args: ["slow-first", "2"], serialSec: 9 },
    "flaky": { tier: "unit", file: "fx-attempt", args: ["flaky", "first"] },
    "always": { tier: "unit", file: "fx-attempt", args: ["always", "always"] },
    "web": { tier: "browser", file: "fx-track", args: ["web", "0"] },
    "flk": { tier: "unit", file: "fx-checks", args: ["flk", "pass"] },
    "unl": { tier: "unit", file: "fx-checks", args: ["unl", "pass"] },
    "nt": { tier: "unit", nodeTest: true, args: ["scripts/probe-fx-pass.mjs"] },
    // 5.5: a quoted glob (node --test expands it; a helper outside it never
    // runs), and probe-lib probes under node --test.
    "glob": { tier: "unit", nodeTest: true, args: ["test/unit/**/*.test.mjs"] },
    "ntc": { tier: "unit", nodeTest: true, args: ["scripts/probe-fx-nt-pass.mjs"] },
    "ntf": { tier: "unit", nodeTest: true, args: ["scripts/probe-fx-nt-fail.mjs"] },
    "nth": { tier: "unit", nodeTest: true, args: ["scripts/probe-fx-nt-hold.mjs"] },
    // 3.18: owned entries. alpha is in the tree; "gone" is not (a published
    // tree without a private plugin), so its entry leaves every run.
    "owned-a": { tier: "unit", owner: "alpha", args: ["owned-a"] },
    "orphan": { tier: "unit", owner: "gone", args: ["orphan"] },
  };
  const manifest = { version: 1, tiers: Object.fromEntries(["unit", "integration", "terminal", "browser", "native", "manual"].map((t) => [t, t])), needs: Object.fromEntries(NEEDS.map((n) => [n, n])), probes };
  fs.writeFileSync(path.join(fx, "test", "probes.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  // The glob entry's tree: two test files (one nested) and a helper beside them.
  const markTest = (id) => `import fs from "node:fs";\nimport { test } from "node:test";\nfs.appendFileSync(process.env.FX_MARKS, "${id}\\n");\ntest("${id}", () => {});\n`;
  fs.mkdirSync(path.join(fx, "test", "unit", "sub"), { recursive: true });
  fs.writeFileSync(path.join(fx, "test", "unit", "a.test.mjs"), markTest("glob-a"));
  fs.writeFileSync(path.join(fx, "test", "unit", "sub", "b.test.mjs"), markTest("glob-b"));
  fs.writeFileSync(path.join(fx, "test", "unit", "helper.mjs"), markTest("glob-helper"));
  // The fixture root keeps no checkout files the runner could have written.
  const listTree = () => {
    const out = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else out.push(path.relative(fx, full));
      }
    };
    walk(fx);
    return out.sort();
  };
  const treeBefore = listTree();

  const work = path.join(tmp, "work");
  fs.mkdirSync(work);
  const marks = path.join(work, "marks");
  const pids = path.join(work, "pids");
  const running = path.join(work, "running");
  const attempts = path.join(work, "attempts");
  const seen = path.join(work, "seen");
  const runTmp = path.join(work, "tmpdir");
  const reset = () => {
    for (const f of [marks, pids, seen]) fs.rmSync(f, { force: true });
    for (const d of [running, attempts, runTmp]) {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d);
    }
  };
  const probeLib = pathToFileURL(path.join(ROOT, "scripts", "probe-lib.mjs")).href;
  const baseEnv = { ...process.env, FX_MARKS: marks, FX_PIDS: pids, FX_RUNNING: running, FX_ATTEMPTS: attempts, FX_SEEN: seen, FX_PROBE_LIB: probeLib, TMPDIR: runTmp, CHROME_PATH: path.join(tmp, "no-chrome") };
  for (const key of ["PROBE_JOBS", "PROBE_BAIL", "REPORT_VIEWER_PTYHOST", "PROBE_LEDGER", "PROBE_RESULT", "PROBE_TIME_SCALE", "FX_PLAN"]) delete baseEnv[key];
  // A CI job's summary and artifact dir never see these fixture runs.
  for (const key of ["GITHUB_STEP_SUMMARY", "PROBE_ARTIFACT_DIR"]) delete baseEnv[key];
  delete baseEnv.MODES;
  // An env override of undefined unsets that variable.
  const envWith = (env) => {
    const out = { ...baseEnv, ...env };
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete out[key];
    return out;
  };
  const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  const rowsOf = (out) => out.split("\n").filter((l) => /^(PASS|FAIL|SKIP|FLAKY) {2}/.test(l));
  const labelsOf = (out) => rowsOf(out).map((l) => l.replace(/^\S+ {2}/, "").split(/ {2,}/)[0]);
  const ranOf = (out) => out.split("\n").filter((l) => l.startsWith("RAN ")).map((l) => JSON.parse(l.slice(4)));
  const run = (args, env = {}, { cwd = work, timeout = 60_000, cmd } = {}) => {
    reset();
    const started = Date.now();
    const r = spawnSync(cmd ?? process.execPath, cmd ? args : [path.join(fx, "scripts", "probe-run.mjs"), ...args], { cwd, encoding: "utf8", env: envWith(env), timeout });
    return { code: r.status, signal: r.signal, out: r.stdout, err: r.stderr, ms: Date.now() - started, rows: rowsOf(r.stdout), labels: labelsOf(r.stdout), ran: ranOf(r.stdout), marks: readLines(marks) };
  };
  const brief = (...rs) => show(...rs.map(({ code, signal, rows, err, marks: m }) => ({ code, signal, rows, marks: m, err: err.slice(0, 300) })));

  // ---------- serial ----------
  const green = run(["ok-a", "ok-b"]);
  check("serial: all green exits 0, a PASS row per probe in the order given, then the done line",
    green.code === 0 && same(green.labels, ["probe-ok-a", "probe-ok-b"]) && /^--- probe-run\.mjs: 2 run ---$/m.test(green.out) && /^All 2 passed\.$/m.test(green.out), brief(green));
  check("serial: each probe runs from the repo root with stdin closed, its PROBE_LEDGER set, no host-mode env",
    green.ran.length === 2 && green.ran.every((r) => r.cwd === fx && r.ledger && r.ptyhost === null && r.file === `scripts/probe-fx-pass.mjs`), show(green.ran));
  const serialOne = run(["ok-a", "ok-b"], { PROBE_JOBS: "1" });
  check("PROBE_JOBS=1 is the serial run (each probe streamed under its === line, no batch header)",
    serialOne.code === 0 && !/PROBE_JOBS=/.test(serialOne.out) && !/^>>> /m.test(serialOne.out) && /^=== probe-ok-a/m.test(serialOne.out), serialOne.out.slice(0, 300));
  const red = run(["ok-a", "red", "throws", "ok-b"]);
  check("a red probe never stops the run: every probe ran, the FAIL rows name the exit code, exit 1",
    red.code === 1 && same(red.marks, ["ok-a", "red", "ok-b"]) && same(red.labels, ["probe-ok-a", "probe-red", "probe-throws", "probe-ok-b"])
    && red.rows[1].startsWith("FAIL  probe-red") && /\(exit 3\)$/.test(red.rows[1]) && /\(exit 1\)$/.test(red.rows[2]), brief(red));
  check("the failures are summed on stderr; the table carries no ❌/✗ (a log reader counts those as failing checks)",
    /probe-run\.mjs: 2 of 4 failed: probe-red probe-throws/.test(red.err) && !red.rows.some((l) => /❌|✗/.test(l)), brief(red));
  const bail = run(["ok-a", "red", "ok-b", "--bail"]);
  const bailEnv = run(["ok-a", "red", "ok-b"], { PROBE_BAIL: "1" });
  check("--bail anywhere (or PROBE_BAIL=1) stops at the first failure: the probe after it never ran, exit 1",
    [bail, bailEnv].every((r) => r.code === 1 && same(r.marks, ["ok-a", "red"]) && /stopped at the first failure \(--bail\)/.test(r.out)), brief(bail, bailEnv));
  const skips = run(["needs-chrome", "skips", "ok-a"]);
  check("an unmet need is a SKIP row naming it and the probe never starts; an exit 77 is a SKIP row; SKIPs beside a PASS exit 0",
    skips.code === 0 && same(skips.marks, ["skips", "ok-a"]) && skips.rows[0].startsWith("SKIP  probe-needs-chrome")
    && /needs chrome \(CHROME_PATH=.* is not an executable\)$/.test(skips.rows[0]) && skips.rows[1].startsWith("SKIP  probe-skips")
    && /^All 1 passed\. \(2 skipped\)$/m.test(skips.out), brief(skips));
  const allSkip = run(["needs-chrome", "skips"]);
  check("a run where every probe skipped exits 77 (nothing ran), so no caller reads it as a pass",
    allSkip.code === 77 && allSkip.marks.length === 1 && /every probe skipped \(2\); nothing ran/.test(allSkip.out) && !/passed/.test(allSkip.out.split("--- ")[1] ?? ""), brief(allSkip));
  const { chromePath } = await import(path.join(fx, "scripts", "probe-needs.mjs"));
  const found = chromePath({ env: envWith({ CHROME_PATH: undefined }) });
  const chromeAuto = run(["needs-chrome"], { CHROME_PATH: undefined });
  const chromeGiven = run(["needs-chrome"], { CHROME_PATH: process.execPath });
  check("a chrome probe gets the Chrome the need found as CHROME_PATH (the probes fall back to the macOS path only); a set CHROME_PATH passes unchanged",
    (found ? chromeAuto.ran[0]?.chrome === found : chromeAuto.rows[0]?.startsWith("SKIP")) && chromeGiven.ran[0]?.chrome === process.execPath, show(found, chromeAuto.ran, chromeGiven.ran));
  // 5.2: each attempt's PROBE_RUN_ID; an rv- dir named with it left in TMPDIR
  // after the attempt is a leak.
  const leakLocal = run(["leaker", "ok-a"], { CI: undefined });
  const leakCi = run(["leaker"], { CI: "true" });
  check("each attempt gets a PROBE_RUN_ID; an rv- dir named with it left behind is the row's note locally and fails the probe under CI=true",
    /^r[0-9a-f]{4}\d+$/.test(leakLocal.ran[0]?.runId ?? "") && leakLocal.code === 0 && leakLocal.rows[0]?.startsWith("PASS")
    && /left 1 temp dir\(s\) in .*rv-leak-r[0-9a-f]{4}\d+-fixture; a failure under CI\)/.test(leakLocal.rows[0]) && !/temp dir/.test(leakLocal.rows[1] ?? "")
    && leakCi.code === 1 && leakCi.rows[0]?.startsWith("FAIL") && /left 1 temp dir\(s\)/.test(leakCi.rows[0]), brief(leakLocal, leakCi));
  const unknown = run(["ok-a", "nope"]);
  check("an unknown name exits 2 in milliseconds and nothing runs",
    unknown.code === 2 && unknown.marks.length === 0 && /unknown probe 'nope'/.test(unknown.err) && unknown.ms < 5000, brief(unknown));
  const bare = run([]);
  check("no names and no --tier/--suite/--group exits 2 (nothing selected); a bad option or PROBE_JOBS exits 2",
    bare.code === 2 && run(["--tier", "moon"]).code === 2 && run(["ok-a"], { PROBE_JOBS: "0" }).code === 2 && run(["ok-a"], { PROBE_JOBS: "x" }).code === 2
    && run(["--frob"]).code === 2, brief(bare));
  const tierNote = run(["--tier", "unit", "integ"]);
  check("a named probe of another tier still runs, after a one-line note",
    tierNote.code === 0 && /^note: integ is tier integration$/m.test(tierNote.out) && same(tierNote.marks, ["integ"]), brief(tierNote));
  const nodeTest = run(["nt"]);
  check("a nodeTest entry runs `node --test <args>`", nodeTest.code === 0 && same(nodeTest.labels, ["probe-nt"]), brief(nodeTest));
  // 5.5: the glob entries, --node-test, and probe-lib's finish() under node --test.
  const glob = run(["glob"]);
  check("a nodeTest glob (test/unit/**/*.test.mjs, quoted) runs every matching file, nested too, and no helper beside them",
    glob.code === 0 && same([...glob.marks].sort(), ["glob-a", "glob-b"]), brief(glob));
  const junitDir = path.join(work, "node-test-junit");
  const perCheck = run(["ntc", "ok-a", "--node-test", junitDir]);
  const ntcXml = fs.existsSync(path.join(junitDir, "probe-ntc.xml")) ? fs.readFileSync(path.join(junitDir, "probe-ntc.xml"), "utf8") : "";
  const cases = [...ntcXml.matchAll(/<testcase name="([^"]+)"/g)].map((m) => m[1]);
  check("--node-test <dir> (made by the runner): a nodeTest probe's checks are one JUnit testcase each in <dir>/probe-<name>.xml; another entry writes none and keeps its row",
    perCheck.code === 0 && same(perCheck.labels, ["probe-ntc", "probe-ok-a"]) && same(cases, ["a first check", "a failing check", "a last check"]) &&
      !/<failure/.test(ntcXml) && same(fs.readdirSync(junitDir), ["probe-ntc.xml"]), show(cases, perCheck.rows, fs.existsSync(junitDir) && fs.readdirSync(junitDir)));
  const ntRed = run(["ntf", "--node-test", junitDir]);
  const ntfXml = fs.existsSync(path.join(junitDir, "probe-ntf.xml")) ? fs.readFileSync(path.join(junitDir, "probe-ntf.xml"), "utf8") : "";
  check("under node --test a failed check is a failed test (its detail the message) and the row is a FAIL",
    ntRed.code === 1 && ntRed.rows[0]?.startsWith("FAIL  probe-ntf") && (ntfXml.match(/<failure/g) || []).length === 1 &&
      /<testcase name="a failing check"[\s\S]*?planned failure/.test(ntfXml), brief(ntRed));
  check("--node-test needs a value (exit 2)", run(["ntc", "--node-test"]).code === 2);
  const hold = run(["nth"]);
  const holdAt = Number(hold.marks.find((m) => m.startsWith("nt-hold finish "))?.split(" ")[2]);
  const holdExit = Date.now() - holdAt;
  check("under node --test a probe still holding a server after finish() exits by probe-lib's unref'd timer: ~5 s after finish, never hung",
    hold.code === 0 && hold.rows[0]?.startsWith("PASS") && holdExit >= 4500 && holdExit <= 8000, show(holdExit, hold.rows));

  // Timeouts and the sweep.
  const hang = run(["hangs", "ok-a"]);
  const hangPids = readLines(pids).flatMap((l) => l.split(" ").map(Number));
  check("a timeout is a FAIL row (timed out after Ns); the run goes on; the probe's whole group is gone",
    hang.code === 1 && hang.rows[0].startsWith("FAIL  probe-hangs") && /\(timed out after 1s\)$/.test(hang.rows[0]) && same(hang.marks, ["hangs", "ok-a"])
    && hangPids.length === 2 && hangPids.every((pid) => !alive(pid)), brief(hang));
  strays.push(...hangPids);
  const stubborn = run(["stubborn"]);
  const stubbornPid = Number(readLines(pids)[0]);
  strays.push(stubbornPid);
  check("a probe that ignores SIGTERM gets SIGKILL after the 5s grace: FAIL, gone, the run ends",
    stubborn.code === 1 && /\(timed out after 1s\)$/.test(stubborn.rows[0]) && stubborn.ms >= 5500 && stubborn.ms < 20_000 && !alive(stubbornPid), brief(stubborn));
  const daemon = run(["daemon"]);
  const [daemonPid, daemonDir] = (readLines(pids)[0] ?? "").split(" ");
  strays.push(Number(daemonPid));
  await sleep(200);
  check("after a timeout the runner sweeps the probe's PROBE_LEDGER dirs: the detached daemon naming one is dead, the dir gone",
    daemon.code === 1 && Number(daemonPid) > 0 && !alive(Number(daemonPid)) && Boolean(daemonDir) && !fs.existsSync(daemonDir), brief(daemon));

  // Signals: the runner forwards them to the running probe's group, prints the table so far and dies by the signal.
  // { group: true } signals the runner's whole process group, as a terminal's
  // Ctrl-C does; { wrapper } starts it through that wrapper.
  const signalled = async (args, sig, env = {}, { group = false, wrapper = null } = {}) => {
    reset();
    const argv = wrapper ? ["/bin/bash", [path.join(fx, "scripts", wrapper), ...args]] : [process.execPath, [path.join(fx, "scripts", "probe-run.mjs"), ...args]];
    const child = spawn(argv[0], argv[1], { cwd: work, env: envWith(env), stdio: ["ignore", "pipe", "pipe"], detached: group });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const deadline = Date.now() + 15_000;
    while (!readLines(pids).length && Date.now() < deadline) await sleep(50);
    await sleep(200);
    if (group) process.kill(-child.pid, sig);
    else child.kill(sig);
    const [code, signal] = await new Promise((resolve) => child.on("close", (c, s) => resolve([c, s])));
    const probePids = readLines(pids).flatMap((l) => l.split(" ").map(Number));
    strays.push(...probePids);
    return { code, signal, out, err, rows: rowsOf(out), probePids };
  };
  const sigint = await signalled(["ok-a", "hangs", "ok-b", "--bail"], "SIGINT");
  check("SIGINT to the runner mid-probe: the probe's group ends, the table so far (no row for it), death BY SIGINT",
    sigint.signal === "SIGINT" && same(labelsOf(sigint.out), ["probe-ok-a"]) && /interrupted during probe-hangs/.test(sigint.out)
    && sigint.probePids.length === 2 && sigint.probePids.every((pid) => !alive(pid)) && !/probe-ok-b/.test(sigint.out.split("---")[0].split("=== probe-hangs")[1] ?? ""), show(sigint));
  const sigterm = await signalled(["hangs", "ok-a"], "SIGTERM", { PROBE_JOBS: "2" });
  check("PROBE_JOBS=2: SIGTERM to the runner ends the in-flight probes and the runner dies BY SIGTERM, the table printed",
    sigterm.signal === "SIGTERM" && /^--- probe-run\.mjs: \d+ run ---$/m.test(sigterm.out) && /stopped by SIGTERM/.test(sigterm.out)
    && sigterm.probePids.every((pid) => !alive(pid)), show(sigterm));
  check("a SIGINT under --bail reads as an interruption, not as the bail", !/first failure/.test(sigint.out), sigint.out.slice(-300));
  const sighup = await signalled(["hangs", "ok-a"], "SIGHUP");
  check("SIGHUP to the runner: the probe's group ends and the runner dies BY SIGHUP",
    sighup.signal === "SIGHUP" && sighup.probePids.length === 2 && sighup.probePids.every((pid) => !alive(pid)), show(sighup));
  const groupCtrlC = await signalled(["ok-a", "par-a", "par-b", "par-c", "hangs"], "SIGINT", { PROBE_JOBS: "3" }, { group: true, wrapper: "probe-unit.sh" });
  check("a terminal's Ctrl-C (SIGINT to the whole group) through probe-unit.sh under PROBE_JOBS=3: the table so far, death BY SIGINT, every probe gone",
    groupCtrlC.signal === "SIGINT" && /^--- probe-unit\.sh: \d+ run ---$/m.test(groupCtrlC.out) && groupCtrlC.probePids.every((pid) => !alive(pid))
    && !/Error|EPIPE|ENOENT/.test(groupCtrlC.err), show(groupCtrlC));
  const ctrlc = run(["ok-a", "ctrl-c", "ok-b"]);
  check("a probe that exits 130 on its own stops the run: its FAIL row, nothing after it, death by SIGINT",
    ctrlc.signal === "SIGINT" && same(ctrlc.marks, ["ok-a"]) && same(ctrlc.labels, ["probe-ok-a", "probe-ctrl-c"]) && /interrupted during probe-ctrl-c/.test(ctrlc.out), brief(ctrlc));

  // --junit and --list.
  const junitFile = path.join(work, "junit.xml");
  const junit = run(["ok-a", "red", "skips", "--junit", junitFile]);
  const xml = fs.existsSync(junitFile) ? fs.readFileSync(junitFile, "utf8") : "";
  check("--junit writes a testsuite: a testcase per row, a <failure> for FAIL, <skipped> for SKIP",
    junit.code === 1 && /<testsuite name="probe-run\.mjs" tests="3" failures="1" skipped="1"/.test(xml) && /<testcase classname="probes\.unit" name="probe-red"[^>]*>\s*<failure message="exit 3"\/>/.test(xml)
    && /<skipped message="needs a fixture moon"\/>|<skipped message="the probe skipped itself \(exit 77\)"\/>/.test(xml), xml.slice(0, 600));
  const summaryFile = path.join(work, "summary.md");
  fs.writeFileSync(summaryFile, "an earlier step's line\n");
  const summarized = run(["ok-a", "red", "skips"], { GITHUB_STEP_SUMMARY: summaryFile });
  const summary = fs.readFileSync(summaryFile, "utf8");
  check("GITHUB_STEP_SUMMARY: the table is appended as Markdown (a heading with the selection and counts, a row per probe with its FAIL/SKIP detail); no file without it",
    summarized.code === 1 && summary.startsWith("an earlier step's line\n### probe-run.mjs ok-a red skips: 3 run (1 PASS, 1 FAIL, 1 SKIP)\n")
    && /^\| PASS \| probe-ok-a \| unit \| \d+ \| {2}\|$/m.test(summary) && /^\| FAIL \| probe-red \| unit \| \d+ \| exit 3 \|$/m.test(summary)
    && /^\| SKIP \| probe-skips \| unit \| \d+ \| .+ \|$/m.test(summary) && !fs.existsSync(path.join(fx, "summary.md")), summary.slice(0, 600));
  const nestedSummary = path.join(work, "nested-summary.md");
  const nested = run(["ok-a"], { GITHUB_STEP_SUMMARY: nestedSummary, PROBE_LEDGER: path.join(work, "outer-ledger") });
  check("GITHUB_STEP_SUMMARY: a run inside a probe (the outer runner's PROBE_LEDGER set) writes no summary; only the job's own run does",
    nested.code === 0 && !fs.existsSync(nestedSummary), brief(nested));
  const list = run(["--list", "--suite", "terminal"]);
  check("--list --suite terminal prints the terminal suite's entries with their tier, runs nothing",
    list.code === 0 && same(list.out.trim().split("\n").map((l) => l.split(/\s+/)[0]), ["dual-a", "dual-b", "single"]) && list.marks.length === 0
    && /^dual-a\s+terminal\s+terminal-suite file=fx-pass args=dual-a$/m.test(list.out), list.out.slice(0, 400));
  check("a run writes nothing into the checkout (its ledgers and logs live in TMPDIR) and leaves nothing in TMPDIR after a green run",
    same(listTree(), treeBefore) && run(["ok-a", "ok-b"]).code === 0 && fs.readdirSync(runTmp).length === 0, show(listTree().filter((f) => !treeBefore.includes(f))));

  // One host (4.14): each terminal-suite entry runs once, in order, with no
  // host-mode env; --modes ptyhost/both is a no-op, dtach is gone, and a
  // manifest entry with `modes` is invalid.
  const suiteRun = run(["--suite", "terminal"]);
  check("--suite terminal: every entry once, in the manifest's order, no host-mode env, no mode in the labels",
    suiteRun.code === 0 && same(suiteRun.labels, ["probe-dual-a", "probe-dual-b", "probe-single"])
    && same(suiteRun.ran.map((r) => r.ptyhost), [null, null, null]) && /^ALL PROBES PASSED$/m.test(suiteRun.out) && !/=== (?:default|dtach) mode/.test(suiteRun.out), brief(suiteRun));
  const oldModes = ["ptyhost", "both"].map((m) => run(["--suite", "terminal", "--modes", m, "dual-b"]));
  const dtachModes = run(["--suite", "terminal", "--modes", "dtach", "dual-b"]);
  const moonModes = run(["--modes", "moon", "dual-b"]);
  check("a leftover --modes ptyhost or both runs what it always ran; --modes dtach exits 2 naming the removal, nothing run; another value exits 2",
    oldModes.every((r) => r.code === 0 && same(r.labels, ["probe-dual-b"]) && same(r.marks, ["dual-b"]))
    && dtachModes.code === 2 && dtachModes.marks.length === 0 && /dtach host was removed/.test(dtachModes.err) && moonModes.code === 2, brief(...oldModes, dtachModes, moonModes));
  const manifestFile = path.join(fx, "test", "probes.json");
  const manifestText = fs.readFileSync(manifestFile, "utf8");
  const withModes = JSON.parse(manifestText);
  withModes.probes["dual-a"].modes = ["ptyhost"];
  fs.writeFileSync(manifestFile, `${JSON.stringify(withModes, null, 2)}\n`);
  const modesField = run(["dual-b"]);
  fs.writeFileSync(manifestFile, manifestText);
  check("a manifest entry with a `modes` field is invalid (exit 2, nothing run)",
    modesField.code === 2 && modesField.marks.length === 0 && /dual-a: unknown field modes/.test(modesField.err), brief(modesField));
  check("there is no dtach need any more", !NEEDS.includes("dtach"), NEEDS.join(" "));

  // Groups and plugins.
  const notif = run(["--group", "notif", "reconnect", "notif-dedupe"]);
  check("--group resolves a short name (reconnect = notif-reconnect) or the full one, in the order given",
    notif.code === 0 && same(notif.labels, ["probe-notif-reconnect", "probe-notif-dedupe"]) && /^All notification probes passed\.$/m.test(notif.out), brief(notif));
  const unitTier = run(["--tier", "unit", "--list"]);
  check("--tier unit includes a plugin manifest's probes.unit names after the core entries",
    unitTier.out.trim().split("\n").at(-1).startsWith("zz-unit") && /plugin=alpha/.test(unitTier.out), unitTier.out.slice(-300));
  const byName = run(["zz-integ", "ok-a"]);
  check("a plugin's probe runs by name, from the repo root, in the order given",
    byName.code === 0 && same(byName.labels, ["probe-zz-integ", "probe-ok-a"]) && byName.ran[0]?.file === "plugins/alpha/probes/probe-zz-integ.mjs", brief(byName));
  const owned = run(["owned-a"]);
  const orphan = run(["orphan"]);
  const orphanAndOk = run(["orphan", "ok-a"]);
  check("an owned entry resolves in its owner's probes/ and runs by name; --list shows owner=; an entry whose owner is not in the tree is absent from --tier and, named, a SKIP row that never starts",
    owned.code === 0 && owned.ran[0]?.file === "plugins/alpha/probes/probe-owned-a.mjs" &&
      /^owned-a\b.*owner=alpha/m.test(unitTier.out) && !/^orphan\b/m.test(unitTier.out) &&
      orphan.code === 77 && orphan.marks.length === 0 && same(orphan.labels, ["probe-orphan"]) && orphan.rows[0]?.startsWith("SKIP") &&
      /SKIP probe-orphan: needs plugins\/gone \(the plugin that owns it is not in this tree\)/.test(orphan.out) &&
      orphanAndOk.code === 0 && same(orphanAndOk.labels, ["probe-ok-a", "probe-orphan"]) && orphanAndOk.rows[1]?.startsWith("SKIP"),
    brief(owned, orphan, orphanAndOk));
  fs.mkdirSync(path.join(fx, "plugins", "zbroken"));
  fs.writeFileSync(path.join(fx, "plugins", "zbroken", "manifest.js"), 'export default { id: "zbroken", probes: { unit: ["Bad Name"] } };\n');
  const broken = run(["ok-a"]);
  fs.rmSync(path.join(fx, "plugins", "zbroken"), { recursive: true, force: true });
  check("a plugin manifest with a bad probe list exits 2 before anything runs, naming it",
    broken.code === 2 && broken.marks.length === 0 && /zbroken/.test(broken.err), brief(broken));
  const m9 = run(["--group", "plugins", "alpha", "plugins-off", "--only", "alpha"]);
  check("--group plugins: a plugin id runs the entries it owns, then its manifest's probes (unit, then integration), then plugins-off with --only <id>",
    m9.code === 0 && same(m9.labels, ["probe-owned-a", "probe-zz-unit", "probe-zz-integ", "probe-plugins-off"])
    && same(m9.ran.map((r) => `${r.file} ${r.args.join(" ")}`.trim()), ["plugins/alpha/probes/probe-owned-a.mjs", "plugins/alpha/probes/probe-zz-unit.mjs", "plugins/alpha/probes/probe-zz-integ.mjs", "scripts/probe-plugins-off.mjs --only alpha"]), brief(m9));
  const onlyBad = [["plugins-off", "--only", "nope"], ["plugins-off", "--only"], ["alpha", "--only", "alpha"], ["plugins-off", "--only", "alpha", "--only", "alpha"]]
    .map((args) => run(["--group", "plugins", ...args]));
  check("--only with no plugin, no id, twice or without plugins-off exits 2 before anything runs",
    onlyBad.every((r) => r.code === 2 && r.marks.length === 0), brief(...onlyBad));

  // ---------- PROBE_JOBS ----------
  const par = run(["--group", "par"], { PROBE_JOBS: "3" });
  const seenBy = Object.fromEntries(readLines(seen).map((l) => l.split(":")).map(([n, s]) => [n, s ? s.split(",") : []]));
  check("PROBE_JOBS=3: one header line, PASS rows in the requested order, the group's done line",
    par.code === 0 && /^probe-run\.mjs: 5 probes, PROBE_JOBS=3$/m.test(par.out) && same(par.labels, ["probe-par-a", "probe-par-b", "probe-par-c", "probe-par-q1", "probe-par-q2"]), brief(par));
  // Two overlapped when either saw the other (both may not: one can start before the other writes its mark).
  const overlapped = (x, y) => Boolean(seenBy[x]?.includes(y) || seenBy[y]?.includes(x));
  check("PROBE_JOBS=3: three 1s probes and two quick ones beat the 3s a serial run needs; every two 1s ones overlapped",
    par.ms < 2900 && overlapped("par-a", "par-b") && overlapped("par-a", "par-c") && overlapped("par-b", "par-c"), show(par.ms, seenBy));
  check("PROBE_JOBS=3: each probe's output prints as one block under its >>> line, never interleaved",
    ["par-a", "par-b", "par-c"].every((n) => new RegExp(`^>>> probe-${n} \\(exit 0, \\d+s\\)\\n${n} start\\n${n} end$`, "m").test(par.out)), par.out.slice(0, 800));
  const first = run(["par-a", "par-b", "slow-first"], { PROBE_JOBS: "2" });
  const firstSeen = Object.fromEntries(readLines(seen).map((l) => l.split(":")).map(([n, s]) => [n, s ? s.split(",") : []]));
  // Launched first, the 2s probe runs beside par-a and then par-b; launched in
  // the order given it would start only once one of them had ended, so it could
  // overlap one at most.
  const firstOverlap = (x, y) => Boolean(firstSeen[x]?.includes(y) || firstSeen[y]?.includes(x));
  check("serialSec launches first under PROBE_JOBS (the 2s slow-first overlapped both 1s probes); rows keep the requested order",
    first.code === 0 && same(first.labels, ["probe-par-a", "probe-par-b", "probe-slow-first"]) && firstOverlap("slow-first", "par-a") && firstOverlap("slow-first", "par-b"),
    show(first.ms, firstSeen, first.labels));
  const flaky = run(["flaky", "par-a", "par-b"], { PROBE_JOBS: "3" });
  const keptLog = (flaky.out.match(/That run's log: (\S+)/) ?? [])[1];
  check("PROBE_JOBS=3: a probe red only beside others reruns alone and is a PASS row marked as such; exit 0",
    flaky.code === 0 && flaky.rows[0] === `PASS  probe-flaky  ${flaky.rows[0].split(/\s+/)[2]}  (passed alone; failed alongside others)`, brief(flaky));
  check("its batch attempt never prints (no ❌ in stdout); one line names that log, kept in TMPDIR",
    !/❌/.test(flaky.out) && Boolean(keptLog) && fs.existsSync(keptLog) && /❌ flaky attempt 1/.test(fs.readFileSync(keptLog, "utf8")), show(keptLog, flaky.out.slice(0, 500)));
  const always = run(["always", "par-a"], { PROBE_JOBS: "2" });
  check("PROBE_JOBS=2: a probe red alone too is a FAIL row with that run's exit; only the alone run's ❌ reaches stdout",
    always.code === 1 && /^FAIL {2}probe-always\s+\d+s {2}\(exit 4\)$/m.test(always.out) && (always.out.match(/❌/g) ?? []).length === 1 && /❌ always attempt 2/.test(always.out), brief(always));
  const parBail = run(["red", "par-a", "par-b", "par-c", "--bail"], { PROBE_JOBS: "1" });
  const jobsBail = run(["red", "par-a", "par-b", "par-c", "--bail"], { PROBE_JOBS: "2" });
  check("PROBE_JOBS=2 --bail launches nothing after the first failure, lets the running one end, reruns nothing; exit 1",
    parBail.code === 1 && jobsBail.code === 1 && !jobsBail.marks.includes("par-c") && !/rerun alone/.test(jobsBail.out) && /--bail/.test(jobsBail.out), brief(jobsBail));
  const web = run(["web", "par-a", "par-b"], { PROBE_JOBS: "3" });
  const webSeen = Object.fromEntries(readLines(seen).map((l) => l.split(":")).map(([n, s]) => [n, s ? s.split(",") : []]));
  check("PROBE_JOBS=3: a browser-tier probe runs alone after the batch, nothing beside it; rows keep the order",
    web.code === 0 && same(web.labels, ["probe-web", "probe-par-a", "probe-par-b"]) && /^probe-run\.mjs: 3 probes, PROBE_JOBS=3 \(1 alone after the batch\)$/m.test(web.out)
    && same(webSeen.web, []) && web.out.indexOf(">>> probe-web (alone, after the batch)") > web.out.indexOf(">>> probe-par-b"), brief(web));
  const jobsCtrlC = run(["long", "ctrl-c", "ok-a"], { PROBE_JOBS: "2" });
  const longPids = readLines(pids).flatMap((l) => l.split(" ").map(Number));
  strays.push(...longPids);
  check("PROBE_JOBS=2: a probe exiting 130 stops the one running beside it (SIGINT to its group, no row), launches nothing more, death by SIGINT",
    jobsCtrlC.signal === "SIGINT" && jobsCtrlC.ms < 10_000 && same(jobsCtrlC.labels, ["probe-ctrl-c"]) && !jobsCtrlC.marks.includes("ok-a")
    && longPids.every((pid) => !alive(pid)), brief(jobsCtrlC));
  const flip = run(["flip", "ok-a"], { PROBE_JOBS: "2" });
  check("PROBE_JOBS=2: a batch attempt's timeout never marks its rerun: the rerun's own exit is the FAIL row",
    flip.code === 1 && /^FAIL {2}probe-flip\s+\d+s {2}\(exit 3\)$/m.test(flip.out), brief(flip));
  const fatalRerun = await signalled(["red", "long"], "SIGTERM", { PROBE_JOBS: "2" });
  check("PROBE_JOBS=2: a SIGTERM before the reruns keeps the note on a probe that only failed beside others",
    fatalRerun.signal === "SIGTERM" && fatalRerun.rows.some((l) => /^FAIL {2}probe-red .*\(failed alongside others; never rerun alone\)$/.test(l)), show(fatalRerun.rows));
  const jobsUnknown = run(["nope"], { PROBE_JOBS: "4" });
  check("PROBE_JOBS=4: an unknown name still exits 2 with nothing on stdout and nothing left in TMPDIR",
    jobsUnknown.code === 2 && jobsUnknown.out === "" && fs.readdirSync(runTmp).length === 0, brief(jobsUnknown));

  // ---------- known flakes and PROBE_TIME_SCALE (5.3) ----------
  // run() resets the attempt counters, so each count is read right after its run.
  const attemptsOf = (name) => Number(fs.existsSync(path.join(attempts, name)) ? fs.readFileSync(path.join(attempts, name), "utf8") : 0);
  const flakyRow = /^FLAKY {2}probe-flk\s+\d+s {2}\(known: a known check \(issue #fx-1\)\)$/;
  const kf = run(["flk", "ok-a"], { FX_PLAN: "known,pass" });
  const kfTries = attemptsOf("flk");
  check("a probe whose only failed check is listed runs once more; a pass then is a FLAKY (known) row, no failure, exit 0",
    kf.code === 0 && kfTries === 2 && flakyRow.test(kf.rows[0]) && kf.rows[1]?.startsWith("PASS  probe-ok-a")
    && /^>>> probe-flk failed only known flakes \(a known check\); it runs once more$/m.test(kf.out)
    && /^All 2 passed\. \(FLAKY \(known\): probe-flk\)$/m.test(kf.out) && !/❌|✗/.test(kf.rows.join("\n")), brief(kf));
  const kfAgain = run(["flk"], { FX_PLAN: "known" });
  const kfAgainTries = attemptsOf("flk");
  check("a known-flake retry that fails too is a FAIL row saying so, after exactly one retry",
    kfAgain.code === 1 && kfAgainTries === 2 && /^FAIL {2}probe-flk\s+\d+s {2}\(exit 1\) {2}\(the known-flake retry failed too\)$/.test(kfAgain.rows[0] ?? ""), brief(kfAgain));
  const noRetry = [["flk", "other,pass"], ["flk", "mixed,pass"], ["flk", "crash,pass"], ["flk", "forged,pass"], ["unl", "known,pass"]].map(([name, plan]) => {
    const r = run([name], { FX_PLAN: plan });
    return { ...r, plan, tries: attemptsOf(name) };
  });
  check("no retry when an unlisted check failed, one failed beside the listed one, the probe crashed before its tally, the tally is another process's, or the check is listed for another probe",
    noRetry.every((r) => r.code === 1 && r.tries === 1 && r.rows[0]?.startsWith("FAIL") && !/runs once more/.test(r.out)), show(noRetry.map(({ plan, code, tries, rows }) => ({ plan, code, tries, rows }))));
  const kfSkip = run(["flk"], { FX_PLAN: "known,skip" });
  check("a known-flake retry that skips itself keeps the failure that earned it: a FAIL row saying so, exit 1",
    kfSkip.code === 1 && /^FAIL {2}probe-flk\s+\d+s {2}\(exit 1\) {2}\(the known-flake retry skipped itself\)$/.test(kfSkip.rows[0] ?? ""), brief(kfSkip));
  const kfBail = run(["flk", "ok-a", "--bail"], { FX_PLAN: "known,pass" });
  const kfJunitFile = path.join(work, "flaky-junit.xml");
  const kfJunit = run(["flk", "--junit", kfJunitFile], { FX_PLAN: "known,pass" });
  const kfXml = fs.existsSync(kfJunitFile) ? fs.readFileSync(kfJunitFile, "utf8") : "";
  check("--bail never stops at a FLAKY row; --junit writes it as a passing testcase whose system-out says FLAKY (known)",
    kfBail.code === 0 && kfBail.marks.includes("ok-a") && flakyRow.test(kfBail.rows[0] ?? "")
    && kfJunit.code === 0 && /tests="1" failures="0" skipped="0"/.test(kfXml) && /<system-out>FLAKY \(known\): a known check \(issue #fx-1\)<\/system-out>/.test(kfXml), brief(kfBail, kfJunit) + kfXml.slice(0, 400));
  const batchBail = run(["flk", "red", "--bail"], { PROBE_JOBS: "2", FX_PLAN: "known,pass" });
  check("PROBE_JOBS=2 --bail: a known flake whose retry the bail stopped is a FAIL row that says so, not \"failed alongside others\"",
    batchBail.code === 1 && /^FAIL {2}probe-flk .*\(failed only known flakes; stopped before its retry\)$/.test(batchBail.rows[0] ?? ""), brief(batchBail));
  const batchPlans = [["known,pass", 0, 2], ["other,known,pass", 0, 3], ["known,known,pass", 1, 2]].map(([plan, code, tries]) => {
    const r = run(["flk", "par-a"], { PROBE_JOBS: "2", FX_PLAN: plan });
    return { ...r, plan, want: { code, tries }, tries: attemptsOf("flk") };
  });
  const [batchKnown, batchEarned, batchTwice] = batchPlans;
  check("PROBE_JOBS=2: a batch failure of only listed checks makes the alone rerun its retry (FLAKY); an alone rerun failing only them earns its one retry; never a third",
    batchPlans.every((r) => r.code === r.want.code && r.tries === r.want.tries)
    && flakyRow.test(batchKnown.rows[0] ?? "") && /failed only known flakes \(a known check\); it reruns alone after the batch/.test(batchKnown.out)
    && /^>>> probe-flk \(rerun alone: only known flakes failed in the batch\)$/m.test(batchKnown.out)
    && flakyRow.test(batchEarned.rows[0] ?? "") && /^>>> probe-flk failed only known flakes \(a known check\); it runs once more$/m.test(batchEarned.out)
    && /\(the known-flake retry failed too\)$/.test(batchTwice.rows[0] ?? ""), show(batchPlans.map(({ plan, code, tries, rows }) => ({ plan, code, tries, rows }))));
  const badFlakes = [
    ["{}", /known-flakes\.json is a list of/],
    ["[", /known-flakes\.json: .*JSON/],
    [[{ ...flakeList[0], probe: "nope" }], /probe "nope" is no probe entry/],
    [[{ ...flakeList[0], probe: "probe-flk" }], /probe "probe-flk" is no probe entry/],
    [[{ ...flakeList[0], issue: "" }], /issue is a non-empty string/],
    [[{ ...flakeList[0], since: "2026-13-45" }], /since is a YYYY-MM-DD date/],
    [[{ ...flakeList[0], owner: "x" }], /unknown field owner/],
    [[flakeList[0], flakeList[0]], /flk lists "a known check" twice/],
  ].map(([body, want]) => {
    fs.writeFileSync(flakesFile, typeof body === "string" ? body : JSON.stringify(body));
    const r = run(["ok-a"]);
    return { ...r, ok: r.code === 2 && r.marks.length === 0 && /known-flakes\.json is invalid; nothing ran/.test(r.err) && want.test(r.err) };
  });
  fs.writeFileSync(flakesFile, JSON.stringify([...flakeList, { ...flakeList[0], probe: "orphan" }]));
  const absentFlake = run(["ok-a"]);
  fs.writeFileSync(flakesFile, `${JSON.stringify(flakeList, null, 2)}\n`);
  check("an invalid known-flakes list (not a list, bad JSON, no such probe, a probe- prefix, an empty field, a bad date, an unknown field, a duplicate) exits 2 before anything runs; an absent plugin's probe may be listed",
    badFlakes.every((r) => r.ok) && absentFlake.code === 0, brief(...badFlakes.filter((r) => !r.ok), absentFlake));
  check("knownFailures: a tally whose failed list does not add up, or that names nothing, earns no retry",
    knownFailures(flakeList, "flk", { passed: 0, total: 2, failed: ["a known check"] }) === null
    && knownFailures(flakeList, "flk", { passed: 1, total: 2, failed: [] }) === null
    && knownFailures(flakeList, "flk", { passed: 1, total: 2, failed: ["a known check"] })?.[0] === flakeList[0], "");
  const scaledHang = run(["hangs"], { PROBE_TIME_SCALE: "3" });
  const badScales = ["x", "0", "-1", "1e3", " 2"].map((v) => run(["ok-a"], { PROBE_TIME_SCALE: v }));
  const hugeScale = run(["ok-a"], { PROBE_TIME_SCALE: "100000" });
  check("PROBE_TIME_SCALE=3 triples a probe's timeout (timeoutSec 1 times out after 3s); a huge scale never overflows the timer into an instant timeout; anything but a positive number exits 2 before anything runs",
    scaledHang.code === 1 && /\(timed out after 3s\)$/.test(scaledHang.rows[0] ?? "") && scaledHang.ms >= 2900
    && hugeScale.code === 0 && hugeScale.rows[0]?.startsWith("PASS") && !/TimeoutOverflowWarning/.test(hugeScale.err)
    && badScales.every((r) => r.code === 2 && r.marks.length === 0 && /PROBE_TIME_SCALE='.*' is not a positive number/.test(r.err)), brief(scaledHang, ...badScales));
  // probe-lib itself: sleep keeps its own time, the bounds scale.
  const libScript = path.join(work, "time-scale.mjs");
  fs.writeFileSync(libScript, [
    "const lib = await import(process.env.FX_PROBE_LIB);",
    "const at = Date.now();",
    "await lib.sleep(300);",
    "const slept = Date.now() - at;",
    "const t1 = Date.now();",
    "let err = '';",
    "try { await lib.waitFor(() => false, { timeoutMs: 300, label: 'never' }); } catch (e) { err = e.message; }",
    "const waited = Date.now() - t1;",
    "const t2 = Date.now();",
    "await lib.sleepScaled(50);",
    "const scaledSleep = Date.now() - t2;",
    "const got = await lib.waitFor(async () => 42, { timeoutMs: 10 });",
    "console.log(JSON.stringify({ scale: lib.timeScale(), scaled: lib.scaledMs(100), slept, waited, err, scaledSleep, got }));",
  ].join("\n"));
  const timed = (scale) => {
    const r = spawnSync(process.execPath, [libScript], { cwd: work, encoding: "utf8", timeout: 30_000, env: envWith({ PROBE_TIME_SCALE: scale }) });
    try {
      return { ...JSON.parse(r.stdout.trim().split("\n").at(-1)), stderr: r.stderr };
    } catch {
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    }
  };
  const [x3, x1, xBad] = [timed("3"), timed(undefined), timed("fast")];
  check("probe-lib at PROBE_TIME_SCALE=3: sleep(300) is unchanged, waitFor's 300ms bound becomes 900ms, sleepScaled and scaledMs triple",
    x3.scale === 3 && x3.scaled === 300 && x3.slept >= 290 && x3.slept < 800 && x3.waited >= 890 && x3.waited < 5000
    && x3.err === "waitFor never timed out after 900ms" && x3.scaledSleep >= 145 && x3.got === 42, show(x3));
  check("probe-lib unset is scale 1 (waitFor gives up at its own bound); a bad value is 1 with one warning",
    x1.scale === 1 && x1.waited >= 290 && x1.err === "waitFor never timed out after 300ms"
    && xBad.scale === 1 && (xBad.stderr.match(/PROBE_TIME_SCALE='fast' is not a positive number; using 1/g) ?? []).length === 1, show(x1, xBad));
  const tallyScript = path.join(work, "tally.mjs");
  const tallyFile = path.join(work, "tally.json");
  fs.writeFileSync(tallyScript, 'const lib = await import(process.env.FX_PROBE_LIB);\nlib.check("first", true);\nlib.check("second; with a semicolon", false);\nlib.finish("probe-tally");\n');
  const tallied = spawnSync(process.execPath, [tallyScript], { cwd: work, encoding: "utf8", timeout: 30_000, env: envWith({ PROBE_RESULT: tallyFile }) });
  let tally = null;
  try {
    tally = JSON.parse(fs.readFileSync(tallyFile, "utf8"));
  } catch {
    /* none */
  }
  check("probe-lib finish() writes PROBE_RESULT: its own pid, the label, the counts and the failed names (a '; ' in a name intact)",
    tallied.status === 1 && same(tally, { pid: tallied.pid, label: "probe-tally", passed: 1, total: 2, failed: ["second; with a semicolon"] }), show(tallied.status, tally));

  // probe-lib's failure artifacts (5.4): a failing probe with PROBE_ARTIFACT_DIR
  // saves its registered dirs' daemon logs and screenshots before the teardown
  // removes them; a pass, a skip or no PROBE_ARTIFACT_DIR saves nothing.
  const artifactScript = path.join(work, "probe-fx-artifacts.mjs");
  fs.writeFileSync(artifactScript, [
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    "const lib = await import(process.env.FX_PROBE_LIB);",
    'const dir = lib.tmpDir("fxa", { keep: true });',
    'for (const [rel, text] of [["state/ptyhost/t1.log", "daemon t1\\n"], ["state/ptyhost/t1.log.old", "older t1\\n"], ["state/ptyhost/t1.pid.json", "{}"], ["shot.png", "png bytes"], ["state/notes.log", "not a daemon log"], ["node_modules/pkg/ptyhost/x.log", "skipped"]]) {',
    "  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });",
    "  fs.writeFileSync(path.join(dir, rel), text);",
    "}",
    "const release = lib.reapOnExit(dir);",
    "fs.writeFileSync(process.env.FX_ARTIFACT_MARK, dir);",
    "// released: the probe tears its dir down itself before it fails.",
    'if (process.argv[3] === "released") { release(); fs.rmSync(dir, { recursive: true, force: true }); }',
    'if (process.argv[2] === "skip") process.exit(77);',
    'if (process.argv[2] === "hang") setInterval(() => {}, 1000);',
    'else { lib.check("the fixture check", process.argv[2] === "pass"); lib.finish("probe-fx-artifacts"); }',
  ].join("\n"));
  const artifactMark = path.join(work, "artifact-dir");
  // `out` is PROBE_ARTIFACT_DIR (null: unset); TMPDIR is `work`, so the
  // fixture's rv-fxa- dir passes reapOnExit's directly-under-tmpdir rule.
  const startArtifactProbe = (how, out, extra = []) => {
    fs.rmSync(artifactMark, { force: true });
    const child = spawn(process.execPath, [artifactScript, how, ...extra], { cwd: work, stdio: "ignore", env: envWith({ PROBE_ARTIFACT_DIR: out ?? undefined, TMPDIR: work, FX_ARTIFACT_MARK: artifactMark }) });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    return { child, exited, dir: () => (fs.existsSync(artifactMark) ? fs.readFileSync(artifactMark, "utf8") : "") };
  };
  const filesUnder = (root) => (fs.existsSync(root) ? fs.readdirSync(root, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(root, f)).isFile()).sort() : []);
  const artifactOut = (how) => path.join(work, `artifacts-${how}`);
  const failing = startArtifactProbe("fail", artifactOut("fail"));
  const failedExit = await failing.exited;
  const failedDir = failing.dir();
  const failedBase = path.basename(failedDir);
  const saved = path.join(artifactOut("fail"), "probe-fx-artifacts");
  const daemonFiles = (base) => [`daemons/${base}__state__ptyhost__t1.log`, `daemons/${base}__state__ptyhost__t1.log.old`].map((f) => f.split("/").join(path.sep));
  check("probe-lib PROBE_ARTIFACT_DIR: a failing probe saves its dirs' ptyhost daemon logs (.log, .log.old) under <dir>/<probe>/daemons/, nothing else (no other log, no png, nothing under node_modules), then its teardown still removes the dir",
    failedExit.code === 1 && failedBase.startsWith("rv-fxa-") && !fs.existsSync(failedDir) && same(filesUnder(saved), daemonFiles(failedBase))
    && fs.readFileSync(path.join(saved, "daemons", `${failedBase}__state__ptyhost__t1.log`), "utf8") === "daemon t1\n", show(failedExit, failedDir, filesUnder(artifactOut("fail"))));
  const released = startArtifactProbe("fail", artifactOut("released"), ["released"]);
  const releasedExit = await released.exited;
  const releasedBase = path.basename(released.dir());
  check("probe-lib PROBE_ARTIFACT_DIR: a dir released (reapOnExit's return) and removed before the probe fails still has its daemon logs saved, read at the release",
    releasedExit.code === 1 && releasedBase.startsWith("rv-fxa-") && same(filesUnder(path.join(artifactOut("released"), "probe-fx-artifacts")), daemonFiles(releasedBase)),
    show(releasedExit, filesUnder(artifactOut("released"))));
  const quiet = [];
  for (const [how, out] of [["pass", artifactOut("pass")], ["skip", artifactOut("skip")], ["fail", null]]) {
    const probe = startArtifactProbe(how, out);
    quiet.push({ how, exit: await probe.exited, dir: probe.dir() });
  }
  check("probe-lib PROBE_ARTIFACT_DIR: a passing or skipping (77) probe saves nothing; without PROBE_ARTIFACT_DIR a failing one saves nothing",
    same(quiet.map((q) => q.exit.code), [0, 77, 1]) && ["pass", "skip"].every((how) => !fs.existsSync(artifactOut(how)))
    && !fs.readdirSync(work).some((f) => f.startsWith("artifacts-") && !["artifacts-fail", "artifacts-released"].includes(f)) && quiet.every((q) => q.dir && !fs.existsSync(q.dir)), show(quiet));
  const hanging = startArtifactProbe("hang", artifactOut("term"));
  const markDeadline = Date.now() + 10_000;
  while (!hanging.dir() && Date.now() < markDeadline) await sleep(50);
  await sleep(200);
  hanging.child.kill("SIGTERM");
  const termedExit = await hanging.exited;
  check("probe-lib PROBE_ARTIFACT_DIR: a probe ended by SIGTERM saves its artifacts too and still dies by the signal",
    termedExit.signal === "SIGTERM" && filesUnder(path.join(artifactOut("term"), "probe-fx-artifacts")).length === 2 && hanging.dir() && !fs.existsSync(hanging.dir()),
    show(termedExit, filesUnder(artifactOut("term"))));

  // ---------- the wrappers ----------
  for (const wrapper of WRAPPERS) {
    const src = fs.readFileSync(path.join(ROOT, "scripts", wrapper), "utf8");
    check(`${wrapper}: a wrapper that holds no probe array and execs probe-run.mjs with its selection`,
      !/^\s*[A-Z_]+=\(/m.test(src) && /^exec node scripts\/probe-run\.mjs --as /m.test(src) && !/probe-runner-lib\.sh/.test(src), src.split("\n").filter((l) => /^exec/.test(l)).join(" "));
  }
  const wrap = (wrapper, args, env = {}) => run([path.join(fx, "scripts", wrapper), ...args], env, { cmd: "/bin/bash" });
  const unitWrap = wrap("probe-unit.sh", ["ok-a", "integ"]);
  const allWrap = wrap("probe-all.sh", ["dual-a"]);
  const notifWrap = wrap("probe-notif-all.sh", ["reconnect"]);
  // Phase 4 increment 4.14: one host; a MODES other tooling still exports is ignored, never an error.
  const modesWraps = ["both", "ptyhost", "dtach", "moon"].map((m) => wrap("probe-all.sh", ["dual-a"], { MODES: m }));
  check("probe-all.sh ignores MODES (4.14): both, ptyhost, dtach or anything else runs the one host's entry once",
    modesWraps.every((r) => r.code === 0 && same(r.labels, ["probe-dual-a"]) && /^ALL PROBES PASSED$/m.test(r.out)), brief(...modesWraps));
  check("the wrappers keep their CLI: probe-unit.sh names (a note for another tier), probe names for probe-all.sh, short names for the groups",
    unitWrap.code === 0 && /^--- probe-unit\.sh: 2 run ---$/m.test(unitWrap.out) && /^note: integ is tier integration$/m.test(unitWrap.out)
    && allWrap.code === 0 && same(allWrap.labels, ["probe-dual-a"]) && /^ALL PROBES PASSED$/m.test(allWrap.out)
    && notifWrap.code === 0 && same(notifWrap.labels, ["probe-notif-reconnect"]), brief(unitWrap, allWrap, notifWrap));

  // ---------- the real tree: a real probe through a real wrapper ----------
  for (const jobs of ["", "2"]) {
    const real = spawnSync("/bin/bash", [path.join(ROOT, "scripts", "probe-all.sh"), "deframer"], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env, PROBE_JOBS: jobs, TMPDIR: runTmp } });
    check(`probe-all.sh deframer in this checkout${jobs ? ` with PROBE_JOBS=${jobs}` : ""}: one PASS row, exit 0`,
      real.status === 0 && same(labelsOf(real.stdout), ["probe-deframer"]) && rowsOf(real.stdout)[0].startsWith("PASS"), show(real.status, real.stdout.slice(-400), real.stderr.slice(-300)));
  }

  // ---------- the real tree: nothing dropped at the switch ----------
  // One-way: every name the arrays held is still selected, in their order;
  // probes added since (a test/probes.json line) are welcome anywhere.
  const legacy = JSON.parse(fs.readFileSync(path.join(FIXTURES, "legacy-arrays.json"), "utf8"));
  // Entries whose owner plugin is not in this tree (probe-run.mjs loadEntries) leave every list.
  const { absent } = await loadEntries(ROOT);
  for (const key of Object.keys(legacy)) if (Array.isArray(legacy[key])) legacy[key] = legacy[key].filter((n) => !absent.has(n));
  const realList = (args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "probe-run.mjs"), "--list", ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) return [{ name: `exit ${r.status}: ${r.stderr}` }];
    return r.stdout.trim().split("\n").filter(Boolean).map((l) => ({ name: l.split(/\s+/)[0] }));
  };
  // The names of `want` that are missing from `have`, or out of their order there.
  const notKept = (want, have) => {
    const missing = want.filter((n) => !have.includes(n));
    const kept = want.filter((n) => have.includes(n)).map((n) => have.indexOf(n));
    const outOfOrder = kept.some((at, i) => i && at < kept[i - 1]);
    return missing.length || outOfOrder ? { missing, order: outOfOrder ? want.filter((n) => have.includes(n)) : [] } : null;
  };
  // 4.14 collapsed DUAL into the one list: the old arrays stay in order within it.
  const suite = realList(["--suite", "terminal"]).map((e) => e.name);
  check("--suite terminal keeps probe-all.sh's DUAL, in order", !notKept(legacy.terminalDual, suite), show(notKept(legacy.terminalDual, suite)));
  check("--suite terminal keeps probe-all.sh's SINGLE, in order", !notKept(legacy.terminalSingle, suite), show(notKept(legacy.terminalSingle, suite)));
  for (const [group, names, prefix] of [["notif", legacy.notif, "notif-"], ["slack", legacy.slack, "slack-"], ["workspaces", legacy.workspaces, ""], ["plugins", legacy.plugins, ""]]) {
    const have = realList(["--group", group]).map((e) => e.name);
    const want = names.map((n) => `${prefix}${n}`);
    check(`--group ${group} keeps its runner's array, in order`, !notKept(want, have), show(notKept(want, have)));
  }
  // Moved out of the unit tier at the switch: they boot a server (runner-lib is gone, replaced by runner).
  const MOVED_OUT = ["files", "notif-agent-label", "cursor-usage", "codex-usage", "linear-inbox"];
  const unitNow = realList(["--tier", "unit"]).map((e) => e.name);
  const integrationNow = realList(["--tier", "integration"]).map((e) => e.name);
  const droppedUnit = legacy.unit.filter((n) => n !== "runner-lib" && !MOVED_OUT.includes(n) && !unitNow.includes(n));
  check("the unit tier keeps every probe of the legacy probe-unit.sh list but the five that boot a server (integration now) and runner-lib (now runner)",
    droppedUnit.length === 0 && MOVED_OUT.every((n) => integrationNow.includes(n)) && unitNow.includes("runner") && unitNow.includes("manifest"),
    show({ droppedUnit, notIntegration: MOVED_OUT.filter((n) => !integrationNow.includes(n)) }));

  // ---------- the real tree: test/known-flakes.json ----------
  // Valid, and each listed check is a name its probe's source still holds
  // (a renamed check would leave an entry that never matches again).
  const { entries: realEntries } = await loadEntries(ROOT);
  const realFlakes = readKnownFlakes(ROOT, new Set([...realEntries.keys(), ...absent.keys()]));
  const staleFlakes = realFlakes.flakes.filter((f) => {
    if (absent.has(f.probe)) return false;
    const { file } = resolveProbeFile(ROOT, f.probe, realEntries.get(f.probe));
    return !(file && fs.readFileSync(path.join(ROOT, file), "utf8").includes(f.check));
  });
  check("test/known-flakes.json is valid, and every check it lists is still named in its probe's source",
    realFlakes.problems.length === 0 && realFlakes.flakes.length > 0 && staleFlakes.length === 0, show(realFlakes.problems, staleFlakes));

  // ---------- the real tree: the node --test entries (5.5) ----------
  // The glob entries are in their tiers, and each entry marked to run a probe
  // file under node --test exits within NODE_TEST_EXIT_MS of its finish() (the
  // tally's write), so no marked probe can hang a run.
  const globEntries = ["node-test-unit", "node-test-integration"].map((n) => realEntries.get(n));
  check("test/probes.json: node-test-unit (unit) and node-test-integration (integration) run their quoted globs under node --test",
    globEntries[0]?.tier === "unit" && same(globEntries[0]?.args, ["test/unit/**/*.test.mjs"]) && globEntries[0]?.nodeTest === true &&
      globEntries[1]?.tier === "integration" && same(globEntries[1]?.args, ["test/integration/**/*.test.mjs"]) && globEntries[1]?.nodeTest === true &&
      unitNow.includes("node-test-unit") && integrationNow.includes("node-test-integration"), show(globEntries));
  const { NODE_TEST_EXIT_MS } = await import(probeLib);
  const marked = [...realEntries].filter(([, e]) => e.nodeTest && (e.args ?? []).some((a) => /\/probe-[^/]+\.mjs$/.test(a)));
  const lateExits = [];
  for (const [name, entry] of marked) {
    const tally = path.join(work, `tally-${name}.json`);
    fs.rmSync(tally, { force: true });
    const r = spawnSync(process.execPath, ["--test", ...entry.args], { cwd: ROOT, encoding: "utf8", env: { ...envWith({}), TMPDIR: os.tmpdir(), PROBE_RESULT: tally }, timeout: 120_000 });
    const after = fs.existsSync(tally) ? Date.now() - fs.statSync(tally).mtimeMs : null;
    if (r.status !== 0 || after === null || after > NODE_TEST_EXIT_MS + 1500) lateExits.push({ name, status: r.status, after });
  }
  check(`each entry marked to run a probe under node --test (${marked.map(([n]) => n).join(", ")}) passes and exits within ${NODE_TEST_EXIT_MS} ms of finish()`,
    marked.length > 0 && lateExits.length === 0, show(lateExits));

  // ---------- probe_path and run-probe.sh (scripts/probe-path.sh), under each bash ----------
  const bashes = [];
  const seenVersions = new Set();
  for (const bash of ["/bin/bash", "bash"]) {
    const v = spawnSync(bash, ["-c", "echo $BASH_VERSION"], { encoding: "utf8" });
    if (v.status !== 0 || seenVersions.has(v.stdout.trim())) continue;
    seenVersions.add(v.stdout.trim());
    bashes.push({ bash, version: v.stdout.trim() });
  }
  check(`found a bash to run probe-path.sh under (${bashes.map((b) => `${b.bash} ${b.version}`).join(", ")})`, bashes.length > 0);
  const ppRoot = path.join(tmp, "pp");
  const pp = ppRoot;
  for (const dir of ["scripts", "plugins/alpha/probes", "plugins/beta/probes", "plugins/beta/probes/probe-dir.mjs"]) fs.mkdirSync(path.join(pp, dir), { recursive: true });
  for (const file of ["probe-path.sh", "run-probe.sh"]) fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(pp, "scripts", file));
  const REPORT = 'console.log("RAN " + JSON.stringify({ file: require("node:path").relative(process.env.FIXTURE_ROOT, process.argv[1]), args: process.argv.slice(2), cwd: require("node:path").relative(process.cwd(), process.env.FIXTURE_ROOT) })); if (process.argv[2] === "exit3") process.exit(3);\n'
    .replace(/require\("node:path"\)/g, "PATH_MOD");
  const REPORT_MJS = `import PATH_MOD from "node:path";\n${REPORT}`;
  for (const file of ["scripts/probe-core-a.mjs", "plugins/alpha/probes/probe-core-a.mjs", "plugins/alpha/probes/probe-plug.mjs",
    "plugins/alpha/probes/probe-twin.mjs", "plugins/beta/probes/probe-twin.mjs"]) fs.writeFileSync(path.join(pp, file), REPORT_MJS);
  fs.writeFileSync(path.join(pp, "plugins/beta/probes/probe-snake.py"), "print('fixture')\n");
  const ppEnv = { ...process.env, FIXTURE_ROOT: ppRoot };
  for (const { bash, version } of bashes) {
    const tag = `bash ${version.split("(")[0]}`;
    const at = (args, cwd = pp) => {
      const r = spawnSync(bash, ["-c", '. "$1/scripts/probe-path.sh"; shift; probe_path "$@"', "probe-path", pp, ...args], { cwd, encoding: "utf8", env: ppEnv, timeout: 20_000 });
      return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
    };
    const core = at(["probe-core-a"]);
    check(`${tag}: probe_path finds scripts/<stem>.mjs first, even when a plugin has that probe too`,
      core.code === 0 && core.out === "scripts/probe-core-a.mjs" && core.err === "", show(core));
    const plug = at(["probe-plug"]);
    check(`${tag}: probe_path finds the one plugins/*/probes/<stem>.mjs, repo-relative at the root`,
      plug.code === 0 && plug.out === "plugins/alpha/probes/probe-plug.mjs" && plug.err === "", show(plug));
    const twin = at(["probe-twin"]);
    check(`${tag}: probe_path fails on two plugins with that probe: status 1, both named, the missing scripts/<stem>.mjs on stdout`,
      twin.code === 1 && twin.out === "scripts/probe-twin.mjs" && /ambiguous/.test(twin.err)
      && twin.err.includes("plugins/alpha/probes/probe-twin.mjs") && twin.err.includes("plugins/beta/probes/probe-twin.mjs"), show(twin));
    const none = at(["probe-none"]);
    const dirOnly = at(["probe-dir"]);
    check(`${tag}: probe_path fails on no probe (a directory of that name is none): status 1, the missing scripts/<stem>.mjs on stdout`,
      none.code === 1 && none.out === "scripts/probe-none.mjs" && /no probe 'probe-none'/.test(none.err) && dirOnly.code === 1 && dirOnly.out === "scripts/probe-dir.mjs", show(none, dirOnly));
    const py = at(["probe-snake", "py"]);
    const pyAsMjs = at(["probe-snake"]);
    const badExt = at(["probe-plug", "js"]);
    check(`${tag}: probe_path <stem> py finds a .py probe; the default is .mjs; another extension fails`,
      py.code === 0 && py.out === "plugins/beta/probes/probe-snake.py" && pyAsMjs.code === 1 && badExt.code === 1 && /unknown extension 'js'/.test(badExt.err), show(py, pyAsMjs, badExt));
    const bad = ["", "../scripts/probe-core-a", ".hidden", "alpha/probes/probe-plug", "probe-*", "probe plug"].map((name) => at([name]));
    check(`${tag}: probe_path refuses a bad name (empty, a path, a dot first, a glob, a space): status 1, never a real path`,
      bad.every((r) => r.code === 1 && r.out === "scripts/.probe-path-invalid.mjs" && /bad probe name/.test(r.err)), show(...bad));
    const elsewhere = [at(["probe-plug"], tmp), at(["probe-core-a"], path.join(pp, "scripts"))];
    check(`${tag}: probe_path answers an absolute path outside the repo root`,
      elsewhere[0].code === 0 && elsewhere[0].out === `${ppRoot}/plugins/alpha/probes/probe-plug.mjs` && elsewhere[1].code === 0 && elsewhere[1].out === `${ppRoot}/scripts/probe-core-a.mjs`, show(...elsewhere));
    const unchecked = spawnSync(bash, ["-c", '. "$1/scripts/probe-path.sh"; node "$(probe_path probe-none)"', "unchecked", pp],
      { cwd: pp, encoding: "utf8", env: ppEnv, input: 'console.log("STDIN-RAN")', timeout: 20_000 });
    check(`${tag}: an unchecked node "$(probe_path <none>)" fails as a missing script did, never reading stdin`,
      unchecked.status !== 0 && !unchecked.stdout.includes("STDIN-RAN") && /Cannot find module/.test(unchecked.stderr), show({ code: unchecked.status, out: unchecked.stdout }));
    const runProbe = (args, cwd = pp) => {
      const r = spawnSync(bash, [path.join(pp, "scripts", "run-probe.sh"), ...args], { cwd, encoding: "utf8", env: ppEnv, timeout: 20_000 });
      return { code: r.status, ran: ranOf(r.stdout), err: r.stderr.trim() };
    };
    const rp = runProbe(["probe-plug", "a", "b c"]);
    const rpElsewhere = runProbe(["probe-plug"], tmp);
    check(`${tag}: run-probe.sh runs the resolved probe with the rest of its arguments, in the caller's directory`,
      rp.code === 0 && same(rp.ran, [{ file: "plugins/alpha/probes/probe-plug.mjs", args: ["a", "b c"], cwd: "" }])
      && rpElsewhere.code === 0 && same(rpElsewhere.ran, [{ file: "plugins/alpha/probes/probe-plug.mjs", args: [], cwd: "pp" }]), show(rp, rpElsewhere));
    const rp3 = runProbe(["probe-core-a", "exit3"]);
    check(`${tag}: run-probe.sh exits with the probe's status`, rp3.code === 3, show(rp3));
    const rpBad = [[], ["probe-none"], ["probe-twin"], ["../x"]].map((args) => runProbe(args));
    check(`${tag}: run-probe.sh exits 2, running nothing, without a name or for none, two or a bad one`,
      rpBad.every((r) => r.code === 2 && r.ran.length === 0 && r.err.length > 0), show(...rpBad));
  }

  // ---------- CI runs this tier ----------
  // Every action pinned to a full SHA (tag beside it), read-only; the plan job
  // picks the profile (its script run here under bash), the unit matrix,
  // integration-macos and quickstart follow it, and the secrets job keeps its
  // private-push skip.
  const workflow = (name) => fs.readFileSync(path.join(ROOT, ".github", "workflows", name), "utf8");
  const jobsOf = (text) => (text.split(/^jobs:\n/m)[1] ?? "").split(/^ {2}(?=[\w-]+:\n)/m).slice(1);
  const ci = workflow("ci.yml");
  const nightly = workflow("nightly.yml");
  const uses = [ci, nightly].flatMap((text) => text.split("\n").filter((l) => /^\s*-?\s*uses:/.test(l)));
  check(".github/workflows/ci.yml and nightly.yml pin every action to a full commit SHA with its tag in a comment",
    uses.length > 0 && uses.every((l) => /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d/.test(l)), uses.join(" | "));
  const jobs = jobsOf(ci);
  const job = (name) => jobs.find((j) => j.startsWith(`${name}:\n`)) ?? "";
  const unitJob = job("unit");
  const integrationJob = job("integration-macos");
  const quickstartJob = job("quickstart");
  const secretsJob = job("secrets");
  const privateSkip = "    if: github.event_name != 'push' || !github.event.repository.private\n";
  check("ci.yml: contents read-only; jobs plan, unit, integration-macos, quickstart, audit, secrets; audit and secrets (only) skip a push while private",
    /^permissions:\n {2}contents: read$/m.test(ci) && same(jobs.map((j) => j.split(":")[0]), ["plan", "unit", "integration-macos", "quickstart", "audit", "secrets"])
    && [job("audit"), secretsJob].every((j) => j.includes(privateSkip)) && jobs.filter((j) => j.includes(privateSkip)).length === 2, jobs.map((j) => j.split(":")[0]).join(", "));
  check("ci.yml unit: the plan's matrix, named `unit (<os>, <node>)`, Ubuntu advisory only in full and unless CI_UBUNTU_REQUIRED (lean's one test job counts), npm ci, both lints, the unit tier with JUnit, the artifacts uploaded on failure",
    /^ {4}needs: plan\n {4}name: unit \(\$\{\{ matrix\.os \}\}, \$\{\{ matrix\.node \}\}\)\n/m.test(unitJob)
    && /^ {6}matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.unit\) \}\}$/m.test(unitJob) && /^ {6}fail-fast: false$/m.test(unitJob)
    && unitJob.includes("continue-on-error: ${{ matrix.os == 'ubuntu-latest' && needs.plan.outputs.profile == 'full' && vars.CI_UBUNTU_REQUIRED != 'true' }}")
    && unitJob.includes("    if: needs.plan.outputs.profile != 'skip'\n")
    && /- run: npm ci\n[\s\S]*- run: npm run lint\n[\s\S]*- run: npm run lint:server\n[\s\S]*- run: node scripts\/probe-run\.mjs --tier unit --junit "\$RUNNER_TEMP\/unit\.xml"\n/.test(unitJob)
    && /PROBE_ARTIFACT_DIR=\$RUNNER_TEMP\/probe-artifacts/.test(unitJob) && /- if: failure\(\)\n\s+uses: actions\/upload-artifact@/.test(unitJob), unitJob.slice(0, 400));
  check("ci.yml, nightly.yml and npm test run node:test inside the unit tier (node-test-unit, 5.5), never as a separate test:unit step",
    ![ci, nightly].some((text) => /npm run (?:--if-present )?test:unit/.test(text)) &&
      !JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts.test.includes("test:unit"));
  check("ci.yml unit: on a pull request, check-upgrade-notes runs against the PR's base sha, passed through env (never interpolated into the script)",
    /- if: github\.event_name == 'pull_request'\n\s+env:\n\s+BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n\s+run: node scripts\/check-upgrade-notes\.mjs --base "\$BASE_SHA"\n/.test(unitJob),
    (unitJob.match(/[^\n]*check-upgrade-notes[^\n]*/) ?? ["(none)"])[0]);
  check("ci.yml integration-macos: only when the plan says so, at PROBE_TIME_SCALE 2, no dtach installed, the integration, terminal and browser tiers, the later tiers only after npm ci passed",
    /^ {4}needs: plan\n {4}if: needs\.plan\.outputs\.integration == 'true'\n {4}name: integration-macos\n {4}runs-on: macos-latest\n/m.test(integrationJob)
    && /PROBE_TIME_SCALE: "2"/.test(integrationJob) && /- id: deps\n\s+run: npm ci\n/.test(integrationJob) && !/dtach|--modes/.test(integrationJob) && /npm run test:integration -- /.test(integrationJob)
    && /- if: \$\{\{ !cancelled\(\) && steps\.deps\.outcome == 'success' \}\}\n\s+run: npm run test:terminal -- --junit /.test(integrationJob)
    && /- if: \$\{\{ !cancelled\(\) && steps\.deps\.outcome == 'success' \}\}\n\s+run: npm run test:browser -- /.test(integrationJob), integrationJob.slice(0, 300));
  // 1.15d: the README's quick start on a clean macOS runner, under exactly
  // integration-macos's condition (so the plan's public-PR guard covers it);
  // the script runs the README's own npm ci, so no step installs first. The
  // job's env is SHELL alone and its steps exactly these four: CI is the one
  // run with MODE and PORT unset (the stranger's inferred primary on 3777).
  const qsSteps = (quickstartJob.split(/^ {4}steps:\n/m)[1] ?? "").split(/^ {6}- /m).slice(1);
  const qsJobEnv = (quickstartJob.match(/^ {4}env:\n((?: {6}.*\n)*)/m) ?? ["", ""])[1].split("\n").filter((l) => l.trim() && !/^\s*#/.test(l));
  check("ci.yml quickstart: only where integration-macos runs (the same `if:`), on macos-latest, a job env of SHELL=/bin/zsh alone, exactly four steps (checkout without credentials, Node from .nvmrc, scripts/ci-quickstart.sh as the job's only run:, its logs uploaded on failure), never continue-on-error or a GITHUB_ENV write",
    /^ {4}needs: plan\n {4}if: needs\.plan\.outputs\.integration == 'true'\n {4}runs-on: macos-latest\n/m.test(quickstartJob)
    && (integrationJob.match(/^ {4}if: .*$/m) ?? [""])[0] === (quickstartJob.match(/^ {4}if: .*$/m) ?? ["-"])[0]
    && same(qsJobEnv, ["      SHELL: /bin/zsh"]) && (quickstartJob.match(/^\s+env:/gm) ?? []).length === 1
    && qsSteps.length === 4
    && /^uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+persist-credentials: false\n$/.test(qsSteps[0])
    && /^uses: actions\/setup-node@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+node-version-file: \.nvmrc\n\s+cache: npm\n$/.test(qsSteps[1])
    && qsSteps[2] === "run: scripts/ci-quickstart.sh\n" && (quickstartJob.match(/\brun:/g) ?? []).length === 1
    && /^if: failure\(\)\n\s+uses: actions\/upload-artifact@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+name: quickstart\n\s+path: \$\{\{ runner\.temp \}\}\/quickstart\n/.test(qsSteps[3] ?? "")
    && !/continue-on-error|GITHUB_ENV|GITHUB_PATH/.test(quickstartJob), show(qsJobEnv, qsSteps));
  // Its README plan (--plan starts nothing): the block as it is today, and a
  // block that drifted fails by name instead of being skipped.
  const quickstart = path.join(ROOT, "scripts", "ci-quickstart.sh");
  const qsPlan = (readme) => spawnSync("bash", [quickstart, "--plan", ...(readme ? [readme] : [])], { encoding: "utf8", cwd: ROOT, env: { PATH: process.env.PATH } });
  const qsReadme = (name, lines) => {
    const file = path.join(work, `quickstart-${name}.md`);
    fs.writeFileSync(file, ["# x", "", "<!-- quickstart:begin -->", "```sh", ...lines, "```", "<!-- quickstart:end -->", ""].join("\n"));
    return file;
  };
  const qsReal = qsPlan();
  const qsBad = {
    unknown: qsPlan(qsReadme("unknown", ["npm ci", "npm install -g scriptorium", "npm run doctor", "npm start"])),
    after: qsPlan(qsReadme("after", ["npm ci", "npm run doctor", "npm start", "npm run open"])),
    hidden: qsPlan(qsReadme("hidden", ["git clone https://example.invalid/x.git && make", "npm ci", "npm run doctor", "npm start"])),
    cdChained: qsPlan(qsReadme("cd-chained", ["git clone https://example.invalid/x.git", "cd x && npm install", "npm ci", "npm run doctor", "npm start"])),
    cdQuoted: qsPlan(qsReadme("cd-quoted", ['cd "my dir"', "npm ci", "npm run doctor", "npm start"])),
    missing: qsPlan(qsReadme("missing", ["npm ci", "npm start"])),
  };
  const qsNoMarkers = path.join(work, "quickstart-none.md");
  fs.writeFileSync(qsNoMarkers, "# no quick start\n");
  qsBad.markers = qsPlan(qsNoMarkers);
  check("scripts/ci-quickstart.sh is executable and parses under bash; --plan reads README.md's block as skip clone, skip cd, run npm ci, run npm run doctor, start npm start",
    (fs.statSync(quickstart).mode & 0o111) !== 0 && spawnSync("bash", ["-n", quickstart]).status === 0 && qsReal.status === 0
    && same(qsReal.stdout.trim().split("\n").map((l) => l.split(" ").slice(0, 2).join(" ")), ["skip git", "skip cd", "run npm", "run npm", "start npm"])
    && same(qsReal.stdout.trim().split("\n").slice(2), ["run npm ci", "run npm run doctor", "start npm start"]), show(qsReal.status, qsReal.stdout, qsReal.stderr));
  check("scripts/ci-quickstart.sh --plan fails (exit 1, naming the line) on a command it does not know, one after npm start, a second command behind a skipped clone or cd line, a cd to a quoted path, a missing step or missing markers",
    Object.values(qsBad).every((r) => r.status === 1 && /ci-quickstart: FAIL /.test(r.stderr))
    && /'npm install -g scriptorium'/.test(qsBad.unknown.stderr) && /'npm run open' after npm start/.test(qsBad.after.stderr)
    && /'git clone https:\/\/example\.invalid\/x\.git && make'/.test(qsBad.hidden.stderr) && /found 1, 0, 1/.test(qsBad.missing.stderr)
    && /does not know: 'cd x && npm install'/.test(qsBad.cdChained.stderr) && /does not know: 'cd "my dir"'/.test(qsBad.cdQuoted.stderr)
    && /quickstart:begin/.test(qsBad.markers.stderr), show(Object.fromEntries(Object.entries(qsBad).map(([k, r]) => [k, [r.status, r.stderr.trim()]]))));
  // Its guard (exit 2, nothing started), on a copy of the script alone in an
  // empty dir: were the guard broken, the next refusal there (no clone) would
  // still start nothing, and its other message fails the check. CI is unset
  // unless a case sets it, so the guard is armed even on a CI runner. A fake
  // npm comes first on PATH: a run that got past a broken guard reaches `npm
  // ci` and exits 97 there, never a real install (with QS_FAKE_DIR it is the
  // fixture server's launcher instead, below).
  const qsCopy = path.join(work, "quickstart-copy");
  fs.mkdirSync(path.join(qsCopy, "scripts"), { recursive: true });
  fs.copyFileSync(quickstart, path.join(qsCopy, "scripts", "ci-quickstart.sh"));
  const qsFakeHome = path.join(work, "quickstart-home");
  fs.mkdirSync(qsFakeHome);
  const qsBin = path.join(work, "quickstart-bin");
  const qsTmp = path.join(work, "quickstart-tmp");
  fs.mkdirSync(qsBin);
  fs.mkdirSync(qsTmp);
  fs.writeFileSync(path.join(qsBin, "npm"), [
    "#!/bin/bash",
    '[ -n "${QS_FAKE_DIR:-}" ] || exit 97',
    'case "$*" in',
    '  ci | "run doctor") exit 0 ;;',
    '  start) exec node "$QS_FAKE_DIR/server.js" ;;',
    "esac",
    "exit 97",
    "",
  ].join("\n"), { mode: 0o755 });
  const busy = net.createServer();
  await new Promise((resolve) => busy.listen(0, "127.0.0.1", resolve));
  const qsFreePort = String(await freePort());
  const qsRun = (dir, env, timeout = 20_000) => spawnSync("bash", [path.join(dir, "scripts", "ci-quickstart.sh")], { encoding: "utf8", cwd: dir, timeout, env: { PATH: `${qsBin}:${process.env.PATH}`, TMPDIR: qsTmp, ...env } });
  const qsGuard = (env) => qsRun(qsCopy, env);
  const qsRootLink = path.join(work, "quickstart-root-link");
  fs.symlinkSync("/", qsRootLink);
  const guards = {
    realHome: qsGuard({ HOME: os.userInfo().homedir, PORT: qsFreePort }),
    noHome: qsGuard({ HOME: path.join(work, "quickstart-missing"), PORT: qsFreePort }),
    rootHome: qsGuard({ HOME: "/", PORT: qsFreePort }),
    rootDotHome: qsGuard({ HOME: "/.", PORT: qsFreePort }),
    rootLinkHome: qsGuard({ HOME: qsRootLink, PORT: qsFreePort }),
    agentDir: qsGuard({ HOME: qsFakeHome, PORT: qsFreePort, CODEX_HOME: path.join(work, "fictional-codex") }),
    busyPort: qsGuard({ HOME: qsFakeHome, PORT: String(busy.address().port) }),
    envFiles: qsGuard({ HOME: qsFakeHome, PORT: qsFreePort, SCRIPTORIUM_MODE: "primary", SCRIPTORIUM_LEAK_SWEEP: "0", SCRIPTORIUM_ENV_FILES: path.join(work, "fictional.env") }),
    stateDir: qsGuard({ HOME: qsFakeHome, PORT: qsFreePort, REPORT_VIEWER_STATE_DIR: path.join(work, "fictional-state") }),
    ciMode: qsGuard({ CI: "true", HOME: qsFakeHome, PORT: qsFreePort, SCRIPTORIUM_MODE: "primary" }),
    ciPort: qsGuard({ CI: "true", HOME: qsFakeHome, PORT: qsFreePort }),
  };
  await new Promise((resolve) => busy.close(resolve));
  check("scripts/ci-quickstart.sh's guard: it refuses HOME=/ and a HOME that is not a directory (and /. or a link to /); outside CI the account's real home (by the user database, not $HOME) and any of our env names but MODE and LEAK_SWEEP, and the agent CLIs' dir names; in CI any of our names (MODE too) and a set PORT; and a port that answers, each exit 2 before anything runs",
    Object.values(guards).every((r) => r.status === 2 && r.stdout === "" && /^ci-quickstart: refusing to run: /.test(r.stderr))
    && /HOME is this account's real home/.test(guards.realHome.stderr) && /HOME must name an existing absolute directory/.test(guards.noHome.stderr)
    && /HOME must name an existing absolute directory other than \/ \(HOME is '\/'\)/.test(guards.rootHome.stderr)
    && /HOME must name an existing absolute directory other than \/ \(HOME is '\/\.'\)/.test(guards.rootDotHome.stderr)
    && /HOME must name an existing absolute directory other than \/ \(HOME is '.*quickstart-root-link'\)/.test(guards.rootLinkHome.stderr)
    && /refusing to run: CODEX_HOME set: outside CI the agent CLIs' dirs/.test(guards.agentDir.stderr)
    && /already answers on 127\.0\.0\.1/.test(guards.busyPort.stderr)
    && /refusing to run: SCRIPTORIUM_ENV_FILES set: outside CI only SCRIPTORIUM_MODE and SCRIPTORIUM_LEAK_SWEEP/.test(guards.envFiles.stderr)
    && /refusing to run: REPORT_VIEWER_STATE_DIR set: outside CI only/.test(guards.stateDir.stderr)
    && /CI=true and SCRIPTORIUM_MODE set/.test(guards.ciMode.stderr) && /CI=true and PORT is set/.test(guards.ciPort.stderr),
    show(Object.fromEntries(Object.entries(guards).map(([k, r]) => [k, [r.status, r.stdout, r.stderr.trim()]]))));
  // Teardown's two functions, run alone (any platform): the pattern is
  // anchored at an argv boundary (a sibling `<state>-old` and another home
  // whose path ends in this one survive), and end_terminals fails when it
  // finds fewer daemons than asked, so a pattern that stopped matching can
  // never pass vacuously. The decoys get the state path in argv only; this
  // harness gets it through env, so pkill never matches the harness.
  const qsText = fs.readFileSync(quickstart, "utf8");
  const qsFn = (name) => (qsText.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m")) ?? [""])[0];
  const qsHarness = path.join(work, "quickstart-terminals.sh");
  fs.writeFileSync(qsHarness, [
    "set -u",
    "ME=ci-quickstart",
    "note() { printf '%s: %s\\n' \"$ME\" \"$*\"; }",
    qsFn("state_pattern"),
    qsFn("end_terminals"),
    'STATE_RE=$(state_pattern "$STATE")',
    // Never pkill with a pattern that matches more than this state dir (an
    // empty one, from a script without state_pattern, matches every process).
    'printf \'%s\\n\' "x --transcript $STATE/t" | grep -E -q -- "$STATE_RE" || exit 3',
    '! printf \'%s\\n\' "x --transcript $STATE-old/t" "x /elsewhere$STATE/t" zsh | grep -E -q -- "$STATE_RE" || exit 3',
    "decoy() { node -e 'setInterval(() => {}, 1000)' -- --transcript \"$1\" >/dev/null 2>&1 & echo $!; }",
    'alive() { if kill -0 "$1" 2>/dev/null; then echo alive; else echo gone; fi; }',
    'ours=$(decoy "$STATE/transcripts/t1")',
    'sibling=$(decoy "$STATE-old/transcripts/t1")',
    'other=$(decoy "/elsewhere$STATE/transcripts/t1")',
    'for pid in "$ours" "$sibling" "$other"; do',
    "  for _ in $(seq 50); do case \"$(ps -p \"$pid\" -o command= 2>/dev/null)\" in *--transcript*) break ;; esac; sleep 0.1; done",
    "done",
    "end_terminals 1",
    'echo "first rc=$? ended=$ENDED ours=$(alive "$ours") sibling=$(alive "$sibling") other=$(alive "$other")"',
    "end_terminals 1",
    'echo "second rc=$? err=$END_ERR"',
    'kill "$ours" "$sibling" "$other" 2>/dev/null',
    "exit 0",
    "",
  ].join("\n"));
  const qsState = path.join(work, "quickstart-term", "Library", "Application Support", "scriptorium");
  const qsTerm = qsFn("state_pattern") && qsFn("end_terminals")
    ? spawnSync("bash", [qsHarness], { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, STATE: qsState } })
    : { status: null, stdout: "", stderr: "state_pattern() or end_terminals() not found in the script" };
  spawnSync("pkill", ["-f", path.join(work, "quickstart-term")], { stdio: "ignore" });
  check("scripts/ci-quickstart.sh teardown: pkill -f of the state pattern ends the daemon naming <state>/..., never a sibling <state>-old or another home ending in <state>; end_terminals 1 then fails when no daemon matches",
    qsFn("state_pattern") !== "" && qsFn("end_terminals") !== "" && qsTerm.status === 0
    && /^first rc=0 ended=1 daemon\(s\), 0 shell\(s\) ours=gone sibling=alive other=alive$/m.test(qsTerm.stdout)
    && /^second rc=1 err=pgrep -f of the state dir found 0 daemon\(s\), not the 1 /m.test(qsTerm.stdout), show(qsTerm.status, qsTerm.stdout, qsTerm.stderr));
  // The rest needs macOS (the script refuses elsewhere): the fresh-clone
  // guard on a committed fixture clone (README.md, .gitignore and the script),
  // then the whole script against a fixture server that `npm start` runs.
  if (process.platform !== "darwin") {
    console.log(`probe-runner: ci-quickstart.sh's clone guard and fixture-server runs are macOS-only (the script refuses ${process.platform}); skipped`);
  } else {
    const qsClone = path.join(work, "quickstart-clone");
    fs.mkdirSync(path.join(qsClone, "scripts"), { recursive: true });
    fs.copyFileSync(quickstart, path.join(qsClone, "scripts", "ci-quickstart.sh"));
    for (const f of ["README.md", ".gitignore"]) fs.copyFileSync(path.join(ROOT, f), path.join(qsClone, f));
    const qsGit = (...args) => spawnSync("git", ["-c", "user.name=Quick Start Fixture", "-c", "user.email=qs-fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: qsClone, encoding: "utf8", env: { PATH: process.env.PATH, HOME: qsFakeHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } });
    const qsMade = [qsGit("init", "-q", "--template=", "-b", "main"), qsGit("add", "-A"), qsGit("commit", "-q", "-m", "fixture")];
    const qsHome = (name) => {
      const home = path.join(work, `quickstart-home-${name}`);
      fs.mkdirSync(home);
      return home;
    };
    // plant(rel): a file at rel (or a dir); the undo removes the first part
    // of rel that did not exist before, so the clone's own files stay.
    const plant = (rel, { dir = false } = {}) => {
      const parts = rel.split("/");
      const first = parts.map((_, i) => path.join(qsClone, ...parts.slice(0, i + 1))).find((p) => !fs.existsSync(p));
      const p = path.join(qsClone, rel);
      fs.mkdirSync(dir ? p : path.dirname(p), { recursive: true });
      if (!dir) fs.writeFileSync(p, "fixture\n");
      return () => first && fs.rmSync(first, { recursive: true, force: true });
    };
    const inClone = (name, planted = [], env = {}) => {
      const undo = planted.map((args) => plant(...args));
      try {
        return qsRun(qsClone, { HOME: qsHome(name), PORT: qsFreePort, ...env });
      } finally {
        for (const u of undo) u();
      }
    };
    const stateHome = qsHome("state-exists");
    fs.mkdirSync(path.join(stateHome, "Library", "Application Support", "scriptorium"), { recursive: true });
    const qsLinked = path.join(work, "quickstart-linked");
    fs.mkdirSync(path.join(qsLinked, "scripts"), { recursive: true });
    fs.copyFileSync(quickstart, path.join(qsLinked, "scripts", "ci-quickstart.sh"));
    fs.writeFileSync(path.join(qsLinked, ".git"), "gitdir: /nonexistent/fixture\n");
    // The account's home under another spelling of the same directory (APFS
    // is case-insensitive; /System/Volumes/Data is the data volume's firmlink).
    const realHome = os.userInfo().homedir;
    const sameDir = (a, b) => {
      try {
        const [x, y] = [fs.statSync(a), fs.statSync(b)];
        return x.dev === y.dev && x.ino === y.ino;
      } catch {
        return false;
      }
    };
    const aliases = [path.join("/System/Volumes/Data", realHome), realHome.toUpperCase()].filter((p) => p !== realHome && sameDir(p, realHome));
    const fresh = {
      control: inClone("control"),
      nodeModules: inClone("node-modules", [["node_modules", { dir: true }]]),
      viewerBin: inClone("viewer-bin", [[".viewer-bin/claude-hooks.json"]]),
      ignored: inClone("ignored", [["scripts/scratch-fixture.mjs"]]),
      untracked: inClone("untracked", [["notes.txt"]]),
      envLocal: inClone("env-local", [[".env.local"]]),
      stateExists: qsRun(qsClone, { HOME: stateHome, PORT: qsFreePort }),
      linked: qsRun(qsLinked, { HOME: qsHome("linked"), PORT: qsFreePort }),
      ...Object.fromEntries(aliases.map((home, i) => [`realHomeAlias${i}`, qsGuard({ HOME: home, PORT: qsFreePort })])),
    };
    const { control, ...refused } = fresh;
    check("scripts/ci-quickstart.sh's guard, on a committed fixture clone: a fresh clone gets past it (to the fake npm ci); node_modules, .viewer-bin, an ignored or untracked file, .env.local, an existing state dir, a linked worktree's .git file and the real home under another spelling are each refused (exit 2) before anything runs",
      qsMade.every((r) => r.status === 0) && control.status === 1 && /run: npm ci/.test(control.stdout) && /FAIL npm ci exited 97/.test(control.stderr)
      && Object.values(refused).every((r) => r.status === 2 && r.stdout === "" && /^ci-quickstart: refusing to run: /.test(r.stderr))
      && /node_modules exists: the quick start needs a fresh clone/.test(fresh.nodeModules.stderr) && /\.viewer-bin exists/.test(fresh.viewerBin.stderr)
      && /--ignored lists !! scripts\/scratch-fixture\.mjs/.test(fresh.ignored.stderr) && /--ignored lists \?\? notes\.txt/.test(fresh.untracked.stderr)
      && /\.env\.local exists/.test(fresh.envLocal.stderr) && /already exists: the quick start is a fresh install/.test(fresh.stateExists.stderr)
      && /is not a clone/.test(fresh.linked.stderr) && aliases.every((_, i) => /HOME is this account's real home/.test(fresh[`realHomeAlias${i}`].stderr)),
      show(aliases, qsMade.map((r) => r.stderr), Object.fromEntries(Object.entries(fresh).map(([k, r]) => [k, [r.status, r.stdout.slice(-200), r.stderr.trim()]]))));
    if (aliases.length === 0) console.log("probe-runner: no other spelling of the account's home is the same directory here; the alias refusal went unchecked");
    // The whole script against a fixture server (npm start runs it): the
    // token header file, the API calls, the stop and the checks. The cases:
    // a pass; a lock naming a live foreign pid (teardown must not SIGTERM
    // it); no daemon behind the terminal (end_terminals 1 fails); a server
    // that makes a plain dir in HOME (step 4 fails on it).
    const qsFake = path.join(work, "quickstart-fake");
    fs.mkdirSync(qsFake);
    fs.writeFileSync(path.join(qsFake, "server.js"), [
      'const fs = require("fs"), http = require("http"), path = require("path"), { spawn } = require("child_process");',
      'const home = process.env.HOME.replace(/\\/+$/, ""), port = Number(process.env.PORT), kase = process.env.QS_FAKE_CASE;',
      'const state = path.join(home, "Library", "Application Support", "scriptorium");',
      "fs.mkdirSync(state, { recursive: true });",
      'const lock = path.join(state, "server.lock");',
      'const lockPid = kase === "foreignLock" ? Number(process.env.QS_FAKE_DECOY) : process.pid;',
      "fs.writeFileSync(lock, JSON.stringify({ pid: lockPid, port }));",
      "let ws = null, term = null;",
      'const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };',
      "http.createServer((req, res) => {",
      '  let body = "";',
      "  req.on(\"data\", (d) => { body += d; }).on(\"end\", () => {",
      '    if (req.headers["x-qs-fixture-token"] !== "fixture") return send(res, 401, { error: "no token" });',
      "    const route = `${req.method} ${req.url}`;",
      '    if (route === "GET /api/config") return send(res, 200, { instance: { mode: "primary", source: "env", reason: "SCRIPTORIUM_MODE=primary" }, features: { workspacesRoot: path.join(state, "workspaces"), reportsRoot: null }, defaultDir: home });',
      '    if (route === "POST /api/workspaces/create") {',
      '      ws = { id: "ws_fixture1", dir: path.join(state, "workspaces", JSON.parse(body).name), items: [] };',
      "      fs.mkdirSync(ws.dir, { recursive: true });",
      '      if (kase === "homeDir") fs.mkdirSync(path.join(home, "Workspaces"));',
      "      return send(res, 200, { workspace: ws });",
      "    }",
      '    if (route === "POST /api/terminals") {',
      '      term = { id: "term_fixture1", cwd: path.join(state, "workspaces", ws.id), alive: true };',
      '      if (kase !== "noDaemon") spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--transcript", path.join(state, "transcripts", term.id)], { detached: true, stdio: "ignore" }).unref();',
      '      ws.items.push({ type: "terminal", ref: { terminalId: term.id } });',
      "      return send(res, 201, { terminal: term });",
      "    }",
      '    if (route === "GET /api/terminals") return send(res, 200, { terminals: term ? [term] : [] });',
      '    if (route === "GET /api/workspaces") return send(res, 200, { workspaces: ws ? [ws] : [] });',
      "    return send(res, 404, { error: route });",
      "  });",
      '}).listen(port, "127.0.0.1", () => {',
      '  fs.writeFileSync(path.join(state, "api-token.header"), "x-qs-fixture-token: fixture\\n");',
      "  console.log(`[boot] state dir=${state} (default)`);",
      "});",
      'process.on("SIGTERM", () => {',
      "  if (lockPid === process.pid) fs.rmSync(lock, { force: true });",
      '  console.log("[shutdown] exit=closed signal=SIGTERM");',
      "  process.exit(0);",
      "});",
      "",
    ].join("\n"));
    // A live process that is not node server.js, orphaned at once (so init
    // reaps it: a zombie child of this probe would still answer kill -0).
    const decoyPid = Number(spawnSync("bash", ["-c", "sleep 120 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
    if (decoyPid > 0) strays.push(decoyPid);
    const alive = (pid) => pid > 0 && !/^Z|^$/.test(spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).stdout.trim());
    const e2e = {};
    for (const kase of ["pass", "foreignLock", "noDaemon", "homeDir"]) {
      const home = qsHome(`e2e-${kase}`);
      e2e[kase] = qsRun(qsClone, { HOME: home, PORT: String(await freePort()), SCRIPTORIUM_MODE: "primary", QS_FAKE_DIR: qsFake, QS_FAKE_CASE: kase, QS_FAKE_DECOY: String(decoyPid) }, 90_000);
      e2e[kase].left = spawnSync("pgrep", ["-f", home], { encoding: "utf8" }).stdout.trim();
      spawnSync("pkill", ["-f", home], { stdio: "ignore" });
    }
    const decoyAlive = alive(decoyPid);
    check("scripts/ci-quickstart.sh against a fixture server: a well-behaved one passes (its daemon ended); a lock naming a foreign pid fails and teardown leaves that pid alive; a terminal with no daemon behind it fails end_terminals 1; a server that makes a plain dir in HOME fails step 4; nothing of any case is left running",
      e2e.pass.status === 0 && /ok: pkill -f of the state dir ended 1 daemon\(s\)/.test(e2e.pass.stdout) && /ok: HOME's new top-level entries: Library \(no plain name\)/.test(e2e.pass.stdout) && /^ci-quickstart: PASS: /m.test(e2e.pass.stdout)
      && e2e.foreignLock.status === 1 && new RegExp(`FAIL server\\.lock's pid ${decoyPid} is not a running node server\\.js`).test(e2e.foreignLock.stderr) && decoyAlive
      && e2e.noDaemon.status === 1 && /FAIL pgrep -f of the state dir found 0 daemon\(s\), not the 1 /.test(e2e.noDaemon.stderr)
      && e2e.homeDir.status === 1 && /FAIL HOME \(.*\) gained Workspaces: only Library/.test(e2e.homeDir.stderr)
      && Object.values(e2e).every((r) => r.left === ""),
      show(decoyPid, decoyAlive, Object.fromEntries(Object.entries(e2e).map(([k, r]) => [k, [r.status, r.left, r.stdout.slice(-300), r.stderr.slice(-500)]]))));
    try {
      process.kill(decoyPid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  check("ci.yml: unit and integration-macos check out the full history (probes read older commits with `git show <sha>:<file>`)",
    [unitJob, integrationJob].every((j) => /uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n(?:\s+[\w-]+: .*\n)*?\s+fetch-depth: 0\n/.test(j)),
    [unitJob, integrationJob].map((j) => (j.match(/fetch-depth: \d+/) ?? ["(none)"])[0]).join(" | "));
  // The plan step's script, dedented, under bash with a fake GITHUB_OUTPUT.
  const planScript = (() => {
    const lines = job("plan").split("\n");
    const at = lines.findIndex((l) => /^\s+run: \|$/.test(l));
    if (at < 0) return "";
    const body = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() && !line.startsWith(" ".repeat(10))) break;
      body.push(line.slice(10));
    }
    return body.join("\n");
  })();
  const plan = (event, priv, input = "") => {
    const outFile = path.join(work, "plan-output");
    const summaryOut = path.join(work, "plan-summary");
    fs.writeFileSync(outFile, "");
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", planScript], { encoding: "utf8", env: { PATH: process.env.PATH, EVENT: event, PRIVATE: priv, INPUT_PROFILE: input, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: summaryOut } });
    const out = Object.fromEntries(fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { code: r.status, profile: out.profile, unit: out.unit ? JSON.parse(out.unit) : null, integration: out.integration, err: r.stderr + r.stdout };
  };
  const FULL = { os: ["macos-latest", "ubuntu-latest"], node: ["22", "24"] };
  const LEAN = { os: ["ubuntu-latest"], node: ["24"] };
  const plans = {
    privatePush: plan("push", "true"), privatePr: plan("pull_request", "true"), unknownPush: plan("push", ""),
    publicPush: plan("push", "false"), publicPr: plan("pull_request", "false"),
    dispatchLean: plan("workflow_dispatch", "false", "lean"), dispatchFull: plan("workflow_dispatch", "true", "full"), dispatchBad: plan("workflow_dispatch", "true", "huge"),
  };
  const is = (p, profile, unit, integration) => p.code === 0 && p.profile === profile && same(p.unit, unit) && p.integration === integration;
  check("ci.yml plan: a private (or unknown) push is skip, a private pull request lean, unit on Ubuntu x 24 and no integration; public is full, the 2x2 matrix and integration-macos; a dispatch takes its input; an unknown profile fails",
    planScript.length > 0 && is(plans.privatePush, "skip", LEAN, "false") && is(plans.privatePr, "lean", LEAN, "false") && is(plans.unknownPush, "skip", LEAN, "false")
    && is(plans.publicPush, "full", FULL, "true") && is(plans.publicPr, "full", FULL, "true")
    && is(plans.dispatchLean, "lean", LEAN, "false") && is(plans.dispatchFull, "full", FULL, "true") && plans.dispatchBad.code !== 0, show(plans));
  const guarded = plan("pull_request", "false");
  const guardScript = planScript.replace(/^(\s*)unit='\{"os":\["macos-latest","ubuntu-latest"\][^\n]*\n\s*integration=true$/m, "$1unit='{}'\n$1integration=false");
  const guardRun = guardScript !== planScript
    ? spawnSync("bash", ["-eo", "pipefail", "-c", guardScript], { encoding: "utf8", env: { PATH: process.env.PATH, EVENT: "pull_request", PRIVATE: "false", INPUT_PROFILE: "", GITHUB_OUTPUT: path.join(work, "guard-output"), GITHUB_STEP_SUMMARY: path.join(work, "guard-summary") } })
    : { status: 0, stdout: "", stderr: "the full profile's lines were not found" };
  check("ci.yml plan: a public pull request whose plan came out without integration-macos and quickstart fails the plan (a skipped required job would pass)",
    guarded.code === 0 && guardRun.status !== 0 && /must run integration-macos and quickstart/.test(guardRun.stdout + guardRun.stderr), show(guardRun.status, guardRun.stdout, guardRun.stderr));
  const verifyAt = secretsJob.indexOf("| sha256sum -c -");
  check("ci.yml: the secrets job checks the pinned gitleaks archive's sha256 before it unpacks it, then scans with .gitleaks.toml and can fail",
    /GITLEAKS_VERSION: \d+\.\d+\.\d+\n/.test(secretsJob) && /GITLEAKS_SHA256: [0-9a-f]{64}\n/.test(secretsJob)
    && verifyAt > 0 && verifyAt < secretsJob.indexOf("tar -xzf") && !/continue-on-error|\|\| *true|--exit-code[ =]0/.test(secretsJob)
    && /"\$RUNNER_TEMP\/gitleaks" dir --config \.gitleaks\.toml --redact /.test(secretsJob), secretsJob.slice(0, 120));
  check("ci.yml: a pull request has one concurrency group per ref and cancels its older run; a push or dispatch has one per commit, never cancelled",
    /^concurrency:\n {2}group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.sha \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m.test(ci),
    (ci.match(/^concurrency:[\s\S]*?\n\n/m) ?? [""])[0]);
  const nightlyJobs = jobsOf(nightly);
  check("nightly.yml: read-only, at 07:17 UTC and on dispatch; every job runs on a dispatch or where CI_NIGHTLY is true; macOS full, macOS on Node 26, the relay, Ubuntu full (advisory), coverage; no dtach install, no host mode (4.14)",
    /^permissions:\n {2}contents: read$/m.test(nightly) && /^ {4}- cron: "17 7 \* \* \*"$/m.test(nightly) && /^ {2}workflow_dispatch:$/m.test(nightly)
    && same(nightlyJobs.map((j) => j.split(":")[0]), ["macos-full", "macos-node26", "relay", "ubuntu-full", "coverage"])
    && nightlyJobs.slice(0, 4).every((j) => j.includes("    if: (github.event_name == 'workflow_dispatch' && inputs.only != 'coverage') || (github.event_name == 'schedule' && vars.CI_NIGHTLY == 'true')\n"))
    && nightlyJobs[4].includes("    if: github.event_name == 'workflow_dispatch' || vars.CI_NIGHTLY == 'true'\n")
    && /node-version: 26\n/.test(nightlyJobs[1]) && /npm audit --prefix cloudflare\/slack-relay --audit-level=high/.test(nightlyJobs[2])
    && /continue-on-error: true/.test(nightlyJobs[3]) && !/continue-on-error/.test([...nightlyJobs.slice(0, 3), nightlyJobs[4]].join(""))
    && !/dtach|MODES|--modes/.test(nightly), nightlyJobs.map((j) => j.split(":")[0]).join(", "));
  // 5.6: a dispatch with only=coverage starts no macOS job; the coverage job's
  // report is an artifact and its summary the job's.
  const coverageJob = nightlyJobs[4] ?? "";
  check("nightly.yml coverage (5.6): an `only` dispatch input (all|coverage); the job on Ubuntu runs npm run coverage into $RUNNER_TEMP, writes summary.txt to the job summary and uploads the report (an error when missing), never continue-on-error",
    /^ {4}inputs:\n {6}only:\n[\s\S]*?options: \[all, coverage\]\n {8}default: all\n/m.test(nightly)
    && /runs-on: ubuntu-latest\n/.test(coverageJob) && /- run: npm run coverage -- --out "\$RUNNER_TEMP\/coverage"\n/.test(coverageJob)
    && /summary\.txt"; echo '```'; \} >> "\$GITHUB_STEP_SUMMARY"/.test(coverageJob)
    && /path: \$\{\{ runner\.temp \}\}\/coverage\/report\n {10}if-no-files-found: error\n/.test(coverageJob)
    && nightlyJobs.slice(0, 4).every((j) => !/runs-on: macos/.test(j) || j.includes("inputs.only != 'coverage'")), coverageJob.slice(0, 200));
} finally {
  for (const pid of strays) {
    try {
      if (pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      /* gone, as it should be */
    }
  }
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-runner");
