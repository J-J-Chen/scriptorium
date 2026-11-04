// Unit probe for the agent-TUI fixture corpus (phase 5 increment 5.7a): the
// screens under test/fixtures/agent-tui/<agent>/<version>/<scenario>.cast
// (asciicast v2: a {version: 2, width, height, env} header line, then one
// [t, "o", data] event per line) still classify the way their
// <scenario>.expect.json says ({agent, version, scenario, recorded, synthetic,
// source?, timeline: [{event, state, footer?}]}, `event` an index into the
// events: the state once events 0..event are on screen). <agent> is the
// adapter kind (claude, codex, cursor). Seed (a) is synthetic (`synthetic`
// true, `recorded` null): converted from the inline rows the screen probes
// assert, by scripts/fixtures/agent-tui-seed.mjs. Seed (b) is recorded (5.7c,
// scripts/record-agent-fixture.mjs): `synthetic` false, `recorded` its date, and
// `castSha256` the sha256 of its .cast (a recording at a seed's path takes that
// seed file over: agent-tui-seed.mjs recordingAt).
//
// Each cast's events are fed in order to the REAL headless mirror
// (terminal-screen.js, at the header's width x height); at each timeline point
// the viewport read is classified two ways:
//   screen   the kind's adapter screenState (agent-adapters.js, Phase 4 4.26:
//            agent-activity-lib.js readAgentScreen) with the server's footer
//            window (terminal.footerRows' default: server.js
//            SCREEN_FOOTER_ROWS) and the last whole sample's workflow rows, as
//            runAgentScreenSample passes them;
//   machine  the REAL createAgentActivity (test/helpers/activity-harness.mjs):
//            one session per cast whose mirror serves that same read (lines,
//            alt, cursor, syncOutput), one sample through observeAgentActivity
//            → runAgentScreenSample, then session.activity.state.
// The corpus vocabulary, and what each path must read:
//   state     screen (SCREEN_VERDICT_STATE)            machine activity.state
//   busy      busy | background   (running), or a      running
//             settled verdict under Claude's box whose
//             workflow row moved since the last whole
//             sample (evidence.workflowAdvanced: the
//             machine holds the tab running on it)
//   waiting   waiting             (waiting)            waiting
//   idle      idle | interrupted  (idle)               idle
//   finished  idle | interrupted  (idle)               finished
//   unknown   unknown             (null)               unchanged by the sample
// The screen cannot tell a turn just over from an idle prompt; the machine can:
// "finished" is an idle-looking point after the cast's own turn ran. A point's
// `footer` pins the exact verdict where the state does not (background,
// interrupted, the idle footer of a busy point its workflow row holds). An
// event with no point is fed to the mirror and never checked or sampled: a seed
// cast leaves a point out where today's reader has a blind spot it accepts
// (Codex's turn start under its MCP row: busy, read as a launch's idle), so
// neither the CLI's state nor the reader's is pinned there.
//
// The machine runs without hooks: no signal, so the post-signal fence never
// applies, and a turn ends only by its dead-man settle. Its quiet and fallback
// windows are scaled down (live 6s / 120s; here SETTLE_MS both): a "finished"
// point is polled until the settle fires, every other point is read as soon as
// its sample lands, far inside SETTLE_MS. What that path cannot see: the settle
// fires on quiet whatever the screen shows, and a busy, idle or unknown sample
// of a running turn re-arms it alike, so busy against finished (a live spinner
// labelled finished still settles) and an idle verdict against an unknown one
// inside a turn are the screen path's call alone. The machine path pins the
// rest: waiting; an abort settling a running turn (interrupted); a mid-frame
// read inside a turn changing nothing (unknown, where the same rows read whole
// would be the abort); a moving workflow row promoting an idle tab; a turn with
// work settling finished, with its API-error stop. The casts replay
// concurrently.
//
// Also checks the corpus shape (an .expect.json beside every .cast and the
// reverse, agent/version/scenario as the path says, a known scenario, a seed
// file synthetic with no recording date, timeline indices in range and in
// order, no stray file but 5.7c's steps/ directory, a recorded fixture's
// castSha256 its cast's), that every seed file is exactly what the generator
// writes unless a recording took its path over (a seed file relabelled as
// recorded names no castSha256, and fails here, as does one that lost points),
// and that every Codex empty composer reads
// empty to Reviews' composer reader (its placeholder dim, as Codex draws it).
// It self-tests the checker through the same emitters the corpus's own checks
// go through: copies of seed fixtures (the generator's text, whatever a
// recording put at that path) whose expect flips one state, one footer, one point to
// unknown or a live spinner to finished fail exactly there, the listed ways
// (the last on the screen path only); a broken corpus tree (a malformed or
// unreadable cast, mismatched and stray files) fails its stray, synthetic and
// shape checks, and only the broken fixtures'; malformed casts and expects are
// reported by name; and the harness refuses a state dir config.js did not
// load with. Nothing a fixture holds is thrown. No server boot, no network;
// the temp dir is removed on exit, a throw's included.
//
// `--corpus <dir>` checks another tree (probe-record-agent-fixture's recorder
// output): its shape and every point both ways, as here. The seed-file check,
// the flips and the checks that name a seed fixture (the API-error stop, the
// Codex composer reads) belong to the default corpus and are skipped there.

import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, timeScale } from "./probe-lib.mjs";
import { createActivityHarness, isolatedStateDir, until } from "../test/helpers/activity-harness.mjs";
import { SCENARIO_NAMES, castSha256, recordingAt, seedFiles } from "./fixtures/agent-tui-seed.mjs";

// Before any server module loads: config.js reads the state dir at evaluation.
const tmp = isolatedStateDir("rv-probe-tui-corpus-");
process.on("exit", () => fsSync.rmSync(tmp, { recursive: true, force: true }));
const DEFAULT_CORPUS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "agent-tui");
const corpusArg = process.argv.indexOf("--corpus");
if (corpusArg >= 0 && !process.argv[corpusArg + 1]) {
  console.error("usage: node scripts/probe-agent-tui-corpus.mjs [--corpus <dir>]");
  process.exit(2);
}
const CORPUS_DIR = corpusArg >= 0 ? path.resolve(process.argv[corpusArg + 1]) : DEFAULT_CORPUS_DIR;
// The default corpus: the seed files, the flips and the seed-named checks run.
const DEFAULT_CORPUS = CORPUS_DIR === DEFAULT_CORPUS_DIR;

const { createTerminalScreen, SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { SCREEN_VERDICT_STATE } = await import("../agent-activity-lib.js");
const { ADAPTERS, AGENT_KINDS, compareAgentVersions } = await import("../agent-adapters.js");
const { SCHEMA } = await import("../config/schema.js");
const { reviewComposerState } = await import("../plugins/pr-reviews/server/pr-review-service.js");

// The server's footer window: server.js SCREEN_FOOTER_ROWS is terminal.footerRows,
// this default when unset.
const FOOTER_ROWS = SCHEMA.find((row) => row.key === "terminal.footerRows").default;
const THROTTLE_MS = 10;
const FENCE_MS = 600; // no hook fires here: the fence never applies
const SETTLE_MS = 1500;

// The scenario names (5.7's core four, then the extended ones).
const SCENARIOS = new Set(SCENARIO_NAMES);
// 5.7c's recorder plays its steps files from test/fixtures/agent-tui/steps/: no
// agent's directory, and no stray either.
const STEPS_DIR = "steps";
// What each corpus state must read: the screen sample's state, the machine's.
const SCREEN_STATE = { busy: "running", waiting: "waiting", idle: "idle", finished: "idle", unknown: null };
const MACHINE_STATE = { busy: "running", waiting: "waiting", idle: "idle", finished: "finished" };
// A settled or unknown verdict under Claude's box whose workflow row moved since
// the last whole sample is live work: agent-activity.js applyAgentScreenVerdict
// holds (or promotes) the tab running on it (applyLiveWorkflowSample).
const WORKFLOW_LIVE_VERDICTS = new Set(["idle", "unknown", "interrupted"]);

// --- parsing: problems are reported, never thrown ------------------------------
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function headerProblems(header) {
  if (!isObject(header)) return ["header: not a JSON object"];
  const problems = [];
  if (header.version !== 2) problems.push(`header: version ${JSON.stringify(header.version)}, not 2`);
  for (const key of ["width", "height"]) {
    if (!Number.isInteger(header[key]) || header[key] < 1) problems.push(`header: ${key} is not a positive integer`);
  }
  if (header.env !== undefined && !isObject(header.env)) problems.push("header: env is not an object");
  return problems;
}

const parseLine = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

// A cast's text → {header, events (each event's data; null where malformed), problems}.
function parseCast(text) {
  const [first, ...rest] = String(text).replace(/\n$/, "").split("\n");
  const header = parseLine(first);
  const problems = headerProblems(header);
  let last = 0;
  const events = rest.map((line, i) => {
    const event = parseLine(line);
    if (!Array.isArray(event) || event.length !== 3 || !Number.isFinite(event[0]) || event[1] !== "o" || typeof event[2] !== "string") {
      problems.push(`event ${i}: not [t, "o", data]`);
      return null;
    }
    if (event[0] < last) problems.push(`event ${i}: t ${event[0]} goes back from ${last}`);
    last = event[0];
    return event[2];
  });
  if (!events.length) problems.push("cast: no events");
  return { header, events, problems };
}

// A footer is a verdict of its point's state; a busy point's may also be a
// settled one that its moving workflow row holds running (screenReading).
const footerFits = (footer, state) =>
  SCREEN_VERDICT_STATE[footer] === SCREEN_STATE[state] || (state === "busy" && WORKFLOW_LIVE_VERDICTS.has(footer));

function pointProblems(point, i, previous, eventCount) {
  const problems = [];
  if (!Number.isInteger(point?.event) || point.event < 0 || point.event >= eventCount) {
    problems.push(`timeline ${i}: event ${JSON.stringify(point?.event)} is out of range (0..${eventCount - 1})`);
  } else if (point.event <= previous) {
    problems.push(`timeline ${i}: event ${point.event} is not after ${previous}`);
  }
  if (!Object.hasOwn(SCREEN_STATE, point?.state)) {
    problems.push(`timeline ${i}: state ${JSON.stringify(point?.state)} is not in the vocabulary`);
  } else if (point.footer !== undefined && !footerFits(point.footer, point.state)) {
    problems.push(`timeline ${i}: footer ${JSON.stringify(point.footer)} is no verdict of state ${point.state}`);
  }
  return problems;
}

// An expect object against its path (`where`: agent, version, scenario), its
// cast's event count and its cast's sha256 → problems.
function expectProblems(expect, where, eventCount, castHash = null) {
  if (!isObject(expect)) return ["expect: not a JSON object"];
  const problems = [];
  for (const key of ["agent", "version", "scenario"]) {
    if (expect[key] !== where[key]) problems.push(`expect: ${key} ${JSON.stringify(expect[key])}, the path says ${where[key]}`);
  }
  // A synthetic (seed) file has no recording date; a recorded one has its date.
  const dated = typeof expect.recorded === "string" && /^\d{4}-\d{2}-\d{2}/.test(expect.recorded);
  if (expect.recorded !== null && !dated) problems.push("expect: recorded is neither null nor a date");
  if (typeof expect.synthetic !== "boolean") problems.push("expect: synthetic is not a boolean");
  else if (expect.synthetic !== (expect.recorded === null)) {
    problems.push(`expect: synthetic ${expect.synthetic} with recorded ${JSON.stringify(expect.recorded)}`);
  }
  // A recording names its cast's bytes: a hand-edited cast, or a seed file
  // relabelled as recorded, does not.
  if (expect.synthetic === false && expect.castSha256 !== castHash) {
    problems.push(`expect: castSha256 ${JSON.stringify(expect.castSha256 ?? null)} is not its cast's sha256`);
  }
  if (!Array.isArray(expect.timeline) || !expect.timeline.length) return [...problems, "expect: no timeline"];
  let previous = -1;
  expect.timeline.forEach((point, i) => {
    problems.push(...pointProblems(point, i, previous, eventCount));
    if (Number.isInteger(point?.event)) previous = Math.max(previous, point.event);
  });
  return problems;
}

// A file's text, or why it could not be read: an unreadable file is a problem.
function readText(file) {
  try {
    return { text: fsSync.readFileSync(file, "utf8") };
  } catch (error) {
    return { problem: `${path.basename(file)}: unreadable (${error.code || error.message})` };
  }
}

// A directory's entries; an unreadable one is a stray named by `rel`.
function entriesOf(dir, rel, strays) {
  try {
    return fsSync.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    strays.push(`${rel}: unreadable (${error.code || error.message})`);
    return [];
  }
}

// One <agent>/<version> directory → its fixtures; strays (a file that is neither
// a cast nor an expect) go to `strays`.
function loadVersionDir(dir, where, strays) {
  const byScenario = new Map();
  for (const entry of entriesOf(dir, `${where.agent}/${where.version}`, strays)) {
    const match = /^(.+)\.(cast|expect\.json)$/.exec(entry.name);
    if (!entry.isFile() || !match) {
      strays.push(`${where.agent}/${where.version}/${entry.name}: not a .cast or .expect.json`);
      continue;
    }
    const files = byScenario.get(match[1]) || {};
    files[match[2] === "cast" ? "cast" : "expect"] = path.join(dir, entry.name);
    byScenario.set(match[1], files);
  }
  return [...byScenario].map(([scenario, files]) => {
    const fixture = { id: `${where.agent}/${where.version}/${scenario}`, where: { ...where, scenario }, problems: [] };
    if (!SCENARIOS.has(scenario)) fixture.problems.push(`scenario ${scenario} is not in the vocabulary`);
    if (!files.cast) fixture.problems.push("no .cast beside its .expect.json");
    if (!files.expect) fixture.problems.push("no .expect.json beside its .cast");
    if (!files.cast || !files.expect) return fixture;
    const [cast, expect] = [readText(files.cast), readText(files.expect)];
    if (cast.problem || expect.problem) {
      fixture.problems.push(...[cast.problem, expect.problem].filter(Boolean));
      return fixture;
    }
    fixture.cast = parseCast(cast.text);
    fixture.expect = parseLine(expect.text);
    const castHash = castSha256(Buffer.from(cast.text, "utf8"));
    fixture.problems.push(...fixture.cast.problems, ...expectProblems(fixture.expect, fixture.where, fixture.cast.events.length, castHash));
    return fixture;
  });
}

// The corpus under `dir` → {fixtures (sorted by id), strays}.
function loadCorpus(dir) {
  const fixtures = [];
  const strays = [];
  for (const agentEntry of entriesOf(dir, ".", strays)) {
    const agent = agentEntry.name;
    if (agentEntry.isDirectory() && agent === STEPS_DIR) continue;
    if (!agentEntry.isDirectory() || !AGENT_KINDS.includes(agent)) {
      strays.push(`${agent}: not an agent kind's directory`);
      continue;
    }
    for (const versionEntry of entriesOf(path.join(dir, agent), agent, strays)) {
      const version = versionEntry.name;
      if (!versionEntry.isDirectory() || compareAgentVersions(version, version) !== 0) {
        strays.push(`${agent}/${version}: not a version directory`);
        continue;
      }
      fixtures.push(...loadVersionDir(path.join(dir, agent, version), { agent, version }, strays));
    }
  }
  return { fixtures: fixtures.sort((a, b) => a.id.localeCompare(b.id)), strays };
}

// --- the checker: every check a corpus gets goes through these emitters ----------
// `emit` is probe-lib's check, or a self-test's recorder of (name, ok, detail).

// A loaded corpus's own checks.
function emitCorpusChecks(loaded, emit) {
  emit(`corpus: ${loaded.fixtures.length} fixtures under ${DEFAULT_CORPUS ? "test/fixtures/agent-tui" : CORPUS_DIR}`, loaded.fixtures.length > 0);
  emit("corpus: no stray file or directory", loaded.strays.length === 0, loaded.strays.join("; "));
  for (const fixture of loaded.fixtures) {
    emit(`${fixture.id}: shape`, fixture.problems.length === 0, fixture.problems.join("; "));
  }
  emit(
    "corpus: every fixture without a recording date is synthetic (seed a)",
    loaded.fixtures.every((f) => f.expect?.recorded !== null || f.expect?.synthetic === true),
  );
}

// What the screen path reads a sample as: its state, or running when the
// sample proves a live workflow (WORKFLOW_LIVE_VERDICTS).
function screenReading(sample) {
  const { workflowAdvanced, inputChrome, pendingDialog } = sample.evidence;
  const workflowLive = workflowAdvanced === true && inputChrome === true && !pendingDialog && WORKFLOW_LIVE_VERDICTS.has(sample.verdict);
  return workflowLive ? "running" : sample.state;
}

const pointLabel = (point) => (point.footer ? `${point.state} (${point.footer})` : point.state);

// One replay's records against their points → one check per point and path.
function emitPointChecks(id, records, emit) {
  for (const { point, sample, before, machine } of records) {
    const name = `${id} @${point.event} ${pointLabel(point)}`;
    const reading = screenReading(sample);
    const screenWant = SCREEN_STATE[point.state];
    const screenOk = reading === screenWant && (point.footer === undefined || sample.verdict === point.footer);
    const footerWant = point.footer ? `, verdict ${point.footer}` : "";
    emit(`${name}: screen`, screenOk, screenOk ? "" : `want ${screenWant}${footerWant}, got ${reading}, verdict ${sample.verdict}`);
    const machineWant = point.state === "unknown" ? before : MACHINE_STATE[point.state];
    emit(`${name}: machine`, machine === machineWant, machine === machineWant ? "" : `want ${machineWant}, got ${machine}`);
  }
}

// --- the corpus shape (pure: runs with or without the mirror) -------------------
const corpus = loadCorpus(CORPUS_DIR);
emitCorpusChecks(corpus, check);

// Seed (a) is generated: each seed file must be exactly what the generator
// writes (rerun `node scripts/fixtures/agent-tui-seed.mjs` after changing it). A
// recorded fixture (5.7c) is not the generator's, and is never compared; one at a
// seed's path (the CLI is still at a seed version) took that seed file over.
if (DEFAULT_CORPUS) {
  const seeds = [...seedFiles()];
  const superseded = seeds.filter(([file]) => recordingAt(file)).map(([file]) => path.relative(CORPUS_DIR, file));
  const drift = seeds
    .filter(([file, text]) => !recordingAt(file) && readText(file).text !== text)
    .map(([file]) => path.relative(CORPUS_DIR, file));
  if (superseded.length) console.log(`  (${superseded.length} seed file(s) taken over by recordings: ${superseded.join(", ")})`);
  check("corpus: every seed file is as scripts/fixtures/agent-tui-seed.mjs writes it", drift.length === 0, drift.join("; "));
} else {
  console.log(`  (--corpus ${CORPUS_DIR}: the seed files, the flips and the seed-named checks are the default corpus's; skipped)`);
}

// The loader and the corpus checks on a broken tree: every defect reported,
// nothing thrown, and exactly the broken fixtures' checks fail.
{
  const broken = path.join(tmp, "broken-corpus");
  const put = (rel, text) => {
    fsSync.mkdirSync(path.dirname(path.join(broken, rel)), { recursive: true });
    fsSync.writeFileSync(path.join(broken, rel), text);
  };
  const cast = '{"version":2,"width":20,"height":4}\n[0,"o","hi"]\n';
  const expect = (fields) => JSON.stringify({ agent: "claude", version: "2.1.288", recorded: null, synthetic: true, timeline: [{ event: 0, state: "idle" }], ...fields });
  put("claude/2.1.288/api-error-stop.cast", cast); // the one well-formed fixture
  put("claude/2.1.288/api-error-stop.expect.json", expect({ scenario: "api-error-stop" }));
  put("claude/2.1.288/idle-prompt.expect.json", expect({ scenario: "idle-prompt" })); // no cast
  put("claude/2.1.288/turn-running.cast", cast); // no expect
  put("claude/2.1.288/turn-finished.cast", cast);
  put("claude/2.1.288/turn-finished.expect.json", "{ not json");
  put("claude/2.1.288/permission-dialog.cast", cast.replace('"version":2', '"version":1'));
  put("claude/2.1.288/permission-dialog.expect.json", expect({ scenario: "permission-dialog" }));
  put("claude/2.1.288/notes.txt", "stray\n");
  put("codex/0.164.0/idle-prompt.cast", cast);
  put("codex/0.164.0/idle-prompt.expect.json", expect({ scenario: "idle-prompt" })); // says claude 2.1.288
  put("codex/0.164.0/coffee-break.cast", cast);
  put("codex/0.164.0/coffee-break.expect.json", expect({ agent: "codex", version: "0.164.0", scenario: "coffee-break" }));
  put("codex/0.164.0/turn-running.cast", cast);
  put("codex/0.164.0/turn-running.expect.json", expect({ agent: "codex", version: "0.164.0", scenario: "turn-running", synthetic: false }));
  put("cursor/latest/idle-prompt.cast", cast);
  put("gemini/1.0.0/idle-prompt.cast", cast);
  put(`${STEPS_DIR}/idle-prompt.json`, "[]\n");
  // An unreadable cast; where chmod cannot make it so (root), it reads fine.
  const cursorDir = "cursor/2026.10.14-941492e";
  put(`${cursorDir}/idle-prompt.cast`, cast);
  put(`${cursorDir}/idle-prompt.expect.json`, expect({ agent: "cursor", version: "2026.10.14-941492e", scenario: "idle-prompt" }));
  fsSync.chmodSync(path.join(broken, cursorDir, "idle-prompt.cast"), 0);
  let denied = true;
  try {
    fsSync.accessSync(path.join(broken, cursorDir, "idle-prompt.cast"), fsSync.constants.R_OK);
    denied = false;
  } catch {
    /* unreadable, as meant */
  }
  const wantProblems = {
    "claude/2.1.288/idle-prompt": /no \.cast beside/,
    "claude/2.1.288/turn-running": /no \.expect\.json beside/,
    "claude/2.1.288/turn-finished": /expect: not a JSON object/,
    "claude/2.1.288/permission-dialog": /header: version 1, not 2/,
    "codex/0.164.0/idle-prompt": /agent "claude", the path says codex.*version "2\.1\.288", the path says 0\.164\.0/,
    "codex/0.164.0/coffee-break": /scenario coffee-break is not in the vocabulary/,
    "codex/0.164.0/turn-running": /synthetic false with recorded null/,
    ...(denied ? { [`${cursorDir}/idle-prompt`]: /idle-prompt\.cast: unreadable \(EACCES\)/ } : {}),
  };
  let loaded = null;
  try {
    loaded = loadCorpus(broken);
  } catch (error) {
    loaded = { error };
  }
  const problemsOf = (id) => (loaded.fixtures || []).find((f) => f.id === id)?.problems.join("; ") || "";
  const strays = (loaded.strays || []).join("; ");
  check(
    "self-test: a broken corpus tree is reported, not thrown",
    !loaded.error &&
      Object.entries(wantProblems).every(([id, want]) => want.test(problemsOf(id))) &&
      /notes\.txt: not a \.cast/.test(strays) &&
      /cursor\/latest: not a version directory/.test(strays) &&
      /gemini: not an agent kind/.test(strays) &&
      !strays.includes(STEPS_DIR),
    loaded.error ? String(loaded.error) : `${strays} | ${(loaded.fixtures || []).map((f) => `${f.id}: ${f.problems.join(", ")}`).join(" | ")}`,
  );
  const emitted = [];
  if (!loaded.error) emitCorpusChecks(loaded, (name, ok) => emitted.push({ name, ok }));
  const failed = emitted.filter((c) => !c.ok).map((c) => c.name).sort();
  const wantFailed = [
    "corpus: no stray file or directory",
    "corpus: every fixture without a recording date is synthetic (seed a)",
    ...Object.keys(wantProblems).map((id) => `${id}: shape`),
  ].sort();
  check(
    "self-test: the broken tree fails its stray, synthetic and shape checks, only the broken fixtures'",
    emitted.some((c) => c.name === "claude/2.1.288/api-error-stop: shape" && c.ok) && JSON.stringify(failed) === JSON.stringify(wantFailed),
    JSON.stringify(failed),
  );
}

// A recording takes a seed's path over only when its expect names its cast's
// sha256: a relabelled seed (no castSha256) or a cast edited after recording does not.
{
  const dir = path.join(tmp, "recording-at");
  fsSync.mkdirSync(dir, { recursive: true });
  const castText = '{"version":2,"width":20,"height":4}\n[0,"o","hi"]\n';
  const put = (name, expect, cast = castText) => {
    fsSync.writeFileSync(path.join(dir, `${name}.cast`), cast);
    fsSync.writeFileSync(path.join(dir, `${name}.expect.json`), JSON.stringify(expect));
    return path.join(dir, `${name}.cast`);
  };
  const head = { agent: "claude", version: "2.1.288", scenario: "idle-prompt", timeline: [{ event: 0, state: "idle" }] };
  const hash = castSha256(Buffer.from(castText));
  const taken = put("taken", { ...head, recorded: "2026-11-01", synthetic: false, castSha256: hash });
  const relabelled = put("relabelled", { ...head, recorded: "2026-11-01", synthetic: false });
  const edited = put("edited", { ...head, recorded: "2026-11-01", synthetic: false, castSha256: hash }, castText.replace("hi", "ho"));
  const seed = put("seed", { ...head, recorded: null, synthetic: true, castSha256: hash });
  check(
    "self-test: a recording takes a seed path over; a relabelled seed, an edited cast or a seed does not",
    recordingAt(taken) && recordingAt(taken.replace(/\.cast$/, ".expect.json")) &&
      !recordingAt(relabelled) && !recordingAt(edited) && !recordingAt(seed) && !recordingAt(path.join(dir, "missing.cast")),
  );
}

// Malformed casts and expects: reported by name.
{
  const where = { agent: "claude", version: "2.1.288", scenario: "idle-prompt" };
  const good = { ...where, recorded: null, synthetic: true, timeline: [{ event: 0, state: "idle" }] };
  const castCases = [
    ["a header that is not JSON", "{version: 2}\n[0,\"o\",\"x\"]\n", /header: not a JSON object/],
    ["a version 1 header", '{"version":1,"width":80,"height":24}\n[0,"o","x"]\n', /header: version 1, not 2/],
    ["a header with no width", '{"version":2,"height":24}\n[0,"o","x"]\n', /header: width is not a positive integer/],
    ["an input event", '{"version":2,"width":80,"height":24}\n[0,"i","x"]\n', /event 0: not \[t, "o", data\]/],
    ["an event that is not JSON", '{"version":2,"width":80,"height":24}\n[0,"o","x"]\n[1,"o",\n', /event 1: not/],
    ["time going backwards", '{"version":2,"width":80,"height":24}\n[2,"o","x"]\n[1,"o","y"]\n', /event 1: t 1 goes back from 2/],
    ["no events", '{"version":2,"width":80,"height":24}\n', /cast: no events/],
  ];
  for (const [name, text, want] of castCases) {
    let got;
    try {
      got = parseCast(text).problems.join("; ");
    } catch (error) {
      got = `threw ${error.message}`;
    }
    check(`self-test: a cast with ${name} is reported`, want.test(got), got);
  }
  const expectCases = [
    ["an event index out of range", { ...good, timeline: [{ event: 3, state: "idle" }] }, /timeline 0: event 3 is out of range \(0\.\.1\)/],
    ["indices out of order", { ...good, timeline: [{ event: 1, state: "idle" }, { event: 0, state: "idle" }] }, /timeline 1: event 0 is not after 1/],
    ["a state outside the vocabulary", { ...good, timeline: [{ event: 0, state: "thinking" }] }, /state "thinking" is not in the vocabulary/],
    ["a footer no verdict of its state", { ...good, timeline: [{ event: 0, state: "idle", footer: "background" }] }, /footer "background" is no verdict of state idle/],
    ["a synthetic file with a recording date", { ...good, recorded: "2026-11-01" }, /synthetic true with recorded "2026-11-01"/],
    ["no timeline", { ...good, timeline: [] }, /expect: no timeline/],
    ["an array", [good], /expect: not a JSON object/],
  ];
  for (const [name, expect, want] of expectCases) {
    let got;
    try {
      got = expectProblems(expect, where, 2).join("; ");
    } catch (error) {
      got = `threw ${error.message}`;
    }
    check(`self-test: an expect with ${name} is reported`, want.test(got), got);
  }
  check("self-test: a well-formed expect has no problems", expectProblems(good, where, 2).length === 0);
  const recorded = { ...good, recorded: "2026-11-01", synthetic: false, castSha256: "a".repeat(64) };
  check(
    "self-test: a recorded expect must name its cast's sha256 (castSha256)",
    expectProblems(recorded, where, 2, "a".repeat(64)).length === 0 &&
      /castSha256 "a{64}" is not its cast's sha256/.test(expectProblems(recorded, where, 2, "b".repeat(64)).join("; ")) &&
      /castSha256 null is not/.test(expectProblems({ ...recorded, castSha256: undefined }, where, 2, "a".repeat(64)).join("; ")),
  );
  check(
    "self-test: a busy point's footer may be the settled verdict its workflow row holds, no other state's",
    expectProblems({ ...good, timeline: [{ event: 0, state: "busy", footer: "idle" }] }, where, 2).length === 0 &&
      /footer "idle" is no verdict of state waiting/.test(expectProblems({ ...good, timeline: [{ event: 0, state: "waiting", footer: "idle" }] }, where, 2).join("; ")),
  );
}

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing or screen.enabled off; skipping the replays)");
  finish("probe-agent-tui-corpus");
}

// --- the replays ------------------------------------------------------------------
const harness = await createActivityHarness({
  tmp,
  constants: {
    AI_SIGNAL_FENCE_MS: FENCE_MS,
    SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
    SCREEN_FOOTER_ROWS: FOOTER_ROWS,
    AI_FINISH_QUIET_MS: SETTLE_MS,
    AI_FINISH_FALLBACK_MS: SETTLE_MS,
  },
  idPrefix: "probe-tui-corpus",
});

// The harness refuses a dir config.js did not load with (the env pointed
// elsewhere after config.js loaded, as a second isolatedStateDir() does).
{
  const other = fsSync.mkdtempSync(path.join(tmp, "other-"));
  let refused = "";
  process.env.REPORT_VIEWER_STATE_DIR = other;
  try {
    (await createActivityHarness({ tmp: other, constants: harness.constants })).dispose();
  } catch (error) {
    refused = error.message;
  } finally {
    process.env.REPORT_VIEWER_STATE_DIR = tmp;
  }
  const ok = /config\.js loaded with STATE_DIR/.test(refused);
  check("self-test: the harness refuses a state dir config.js did not load with", ok, ok ? "" : refused || "no refusal");
}

// The machine's state after a sample: a "finished" point waits out the settle.
async function machineStateAfter(session, want) {
  if (want === "finished") await until(() => harness.state(session) === "finished", (SETTLE_MS + 3000) * timeScale());
  return harness.state(session);
}

// Codex's composer where the cursor sits (a TerminalScreen.readFrame() frame)
// as Reviews reads it (pr-review-service.js reviewComposerState), or null when
// that row shows no placeholder. Codex draws the placeholder dim after a plain
// marker, which reads "empty"; a plain placeholder reads as typed text.
const CODEX_PLACEHOLDER = "Ask Codex to do anything";
function codexComposerRead(frame) {
  const cells = frame?.rows?.[frame.cursorRow]?.cells;
  const text = Array.isArray(cells) ? cells.map((cell) => cell.chars).join("") : "";
  return text.includes(CODEX_PLACEHOLDER) ? reviewComposerState(frame) : null;
}

// Replays one fixture's cast (`expect` defaults to its own) → one record per
// timeline point: {point, sample (the screen path's), before and machine (the
// session's state before and after its sample), stop (activity.stop), composer
// (codexComposerRead, Codex only)}.
async function replay(fixture, expect = fixture.expect) {
  const { header, events } = fixture.cast;
  const screen = createTerminalScreen({ cols: header.width, rows: header.height });
  const adapter = ADAPTERS[expect.agent];
  const session = harness.newSession("idle", expect.agent);
  const records = [];
  let previousRows = null;
  let fed = 0;
  try {
    for (const point of expect.timeline) {
      while (fed <= point.event) screen.feed(events[fed++]);
      const view = await screen.readViewport();
      const composer = expect.agent === "codex" ? codexComposerRead(screen.readFrame()?.frame) : null;
      const sample = adapter.screenState(view, { previousRows, footerRows: FOOTER_ROWS });
      if (sample.workflowRows !== null) previousRows = sample.workflowRows;
      const before = harness.state(session);
      const landed = await harness.sample(session, view);
      const machine = landed ? await machineStateAfter(session, point.state) : "(sample never landed)";
      records.push({ point, sample, before, machine, stop: session.activity.stop ?? null, composer });
    }
  } finally {
    screen.dispose();
  }
  return records;
}

const replayable = corpus.fixtures.filter((f) => f.problems.length === 0);
// The checker's self-tests: copies whose expect changes one point, replayed and
// checked through the same emitter as the corpus; each must fail exactly there,
// exactly the listed ways.
const FLIPS = [
  {
    name: "the permission dialog's waiting point flipped to idle",
    id: "claude/2.1.288/permission-dialog",
    pick: (p) => p.state === "waiting",
    to: { state: "idle" },
    fails: ["screen", "machine"],
  },
  {
    name: "the background task's background footer flipped to busy",
    id: "claude/2.1.288/background-task",
    pick: (p) => p.footer === "background",
    to: { footer: "busy" },
    fails: ["screen"],
  },
  {
    name: "the idle prompt's point flipped to busy",
    id: "claude/2.1.288/idle-prompt",
    pick: (p) => p.state === "idle",
    to: { state: "busy" },
    fails: ["screen", "machine"],
  },
  {
    name: "a turn's first busy point flipped to unknown",
    id: "claude/2.1.288/turn-running",
    pick: (p) => p.state === "busy",
    to: { state: "unknown" },
    fails: ["screen", "machine"],
  },
  // The machine settles a static live spinner as it would an idle box (the
  // header's "cannot see"): only the screen path tells busy from finished.
  {
    name: "a turn's live spinner labelled finished",
    id: "claude/2.1.288/turn-finished",
    pick: (p) => p.state === "busy",
    to: { state: "finished" },
    fails: ["screen"],
  },
];
// The flips run on the seed generator's own text for their id, never on disk: a
// recording that took a seed path over (a CLI still at a seed version) has its
// own timeline, and the checker's self-tests stay on the shapes they were written for.
function seedFixture(id) {
  const [agent, version, scenario] = id.split("/");
  const seeds = seedFiles();
  const base = path.join(DEFAULT_CORPUS_DIR, agent, version, scenario);
  const [castText, expectText] = [seeds.get(`${base}.cast`), seeds.get(`${base}.expect.json`)];
  if (castText === undefined || expectText === undefined) return null;
  const fixture = { id, where: { agent, version, scenario }, problems: [], cast: parseCast(castText), expect: parseLine(expectText) };
  fixture.problems.push(...fixture.cast.problems, ...expectProblems(fixture.expect, fixture.where, fixture.cast.events.length));
  return fixture.problems.length ? null : fixture;
}
const flips = (DEFAULT_CORPUS ? FLIPS : []).map((flip) => {
  const source = seedFixture(flip.id);
  const index = source ? source.expect.timeline.findIndex(flip.pick) : -1;
  const timeline = index >= 0 ? source.expect.timeline.map((p, i) => (i === index ? { ...p, ...flip.to } : p)) : null;
  return { ...flip, source, index, expect: timeline && { ...source.expect, timeline } };
});

const [replays, flipRecords] = await Promise.all([
  Promise.all(replayable.map((fixture) => replay(fixture))),
  Promise.all(flips.map((flip) => (flip.expect ? replay(flip.source, flip.expect) : null))),
]);
replayable.forEach((fixture, i) => emitPointChecks(fixture.id, replays[i], check));

// An API error that ended the turn: the screen reads it, and the machine's
// finished state carries it (activity.stop, agent-stops.md).
if (DEFAULT_CORPUS) {
  const i = replayable.findIndex((f) => f.id === "claude/2.1.288/api-error-stop");
  const last = i >= 0 ? replays[i].at(-1) : null;
  check(
    "claude/2.1.288/api-error-stop: the finished point carries the API error both ways",
    /^API Error:/.test(last?.sample.evidence.apiErrorStop?.message || "") && /^API Error:/.test(last?.stop?.message || ""),
    JSON.stringify({ screen: last?.sample.evidence.apiErrorStop, stop: last?.stop }),
  );
}

// Codex's empty composer, wherever the cursor rests on it: empty to Reviews.
if (DEFAULT_CORPUS) {
  const reads = replayable.flatMap((f, i) => replays[i].filter((r) => r.composer).map((r) => ({ at: `${f.id} @${r.point.event}`, composer: r.composer })));
  const wrong = reads.filter((r) => r.composer !== "empty").map((r) => `${r.at}: ${r.composer}`);
  check(
    `codex: every empty composer reads empty to Reviews' composer reader, its placeholder dim as Codex draws it (${reads.length} reads)`,
    reads.length > 0 && wrong.length === 0,
    wrong.join("; "),
  );
}

flips.forEach((flip, i) => {
  const emitted = [];
  if (flipRecords[i]) emitPointChecks(flip.id, flipRecords[i], (name, ok, detail) => emitted.push({ name, ok, detail }));
  const point = flip.expect?.timeline[flip.index];
  const want = point ? flip.fails.map((via) => `${flip.id} @${point.event} ${pointLabel(point)}: ${via}`).sort() : ["(no such point)"];
  const failed = emitted.filter((c) => !c.ok);
  check(
    `self-test: ${flip.name} fails there, ${flip.fails.join(" and ")}`,
    JSON.stringify(failed.map((c) => c.name).sort()) === JSON.stringify(want),
    JSON.stringify(failed.map((c) => `${c.name} — ${c.detail}`)),
  );
});

harness.dispose();
finish("probe-agent-tui-corpus");
