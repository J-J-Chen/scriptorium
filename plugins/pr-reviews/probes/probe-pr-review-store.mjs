// Pure probe for pr-review-store.js over a temp dir (no server, no git writes):
// settings stay strict and version stays 1; the new top-level preferences /
// tracked / skipped / migrations sections round-trip and fall back to defaults
// (never a quarantine) when malformed; phrases reject control characters; run
// records keep the legacy `state` enum, sub-array caps and prune protections;
// the state-files.js load path (2.2b: a newer version's file served read-only
// and never written, unknown top-level / settings / preference / verdict keys
// kept on disk and never served, corrupt / version-less / not-a-file / unusable
// files moved aside with a `pr-reviews` problem, an oversize, unstatable or
// unreadable file kept in memory only, one it can't chmod loaded with a
// warning); and a file written by this store still loads
// under the PREVIOUS store (read from git at ROLLBACK_REF, the last commit
// before the Reviews redesign) — the rollback contract (skipped, with a note,
// in a tree whose history lacks that commit: a published one).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The pre-redesign store a rollback would run. Pinned: HEAD stops being the old
// store once the redesign is committed.
const ROLLBACK_REF = "81ded3d";
import { check, finish, requireNeeds } from "../../../scripts/probe-lib.mjs";
import { DEFAULT_PREFERENCES } from "../../../scripts/fixtures/pr-reviews-contract.mjs";
import {
  createPrReviewStore, DEFAULT_ADD_ONS, DEFAULT_PR_REVIEW_PROMPT, DEFAULT_VERDICT_PHRASES, legacyRunState, validatePhrase,
} from "../server/pr-review-store.js";

// It reads the pre-redesign store from git (it was the root's pr-review-store.js then).
requireNeeds(["git"]);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-pr-review-store-"));
const silent = { warn() {} };
const ID = "github.com:1000001";
const OTHER = "github.com:1234";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let fileSeq = 0;
const fresh = (name = `store-${++fileSeq}.json`) => path.join(root, name);
function run(id, extra = {}) {
  return { id, identityKey: "github.com:1234", prKey: "example/repo#7", state: "running", createdAt: "2026-09-30T12:00:00Z", settings: { prompt: DEFAULT_PR_REVIEW_PROMPT }, ...extra };
}
function throwsCode(fn, code, field) {
  try { fn(); return false; } catch (error) { return error.code === code && (field === undefined || error.field === field); }
}
const quarantined = (file) => fs.readdirSync(path.dirname(file)).some((name) => name.startsWith(`${path.basename(file)}.corrupt-`));

try {
  // --- settings (unchanged contract) -----------------------------------------
  {
    const filePath = fresh("reviews.json");
    const store = createPrReviewStore({ filePath, defaultRepositories: [{ repository: "Example/Repo", path: root }], log: silent });
    check("default prompt questions the premise and asks for likelihood and impact per finding", store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT &&
      /questioning the premise/.test(DEFAULT_PR_REVIEW_PROMPT) && DEFAULT_PR_REVIEW_PROMPT.split("{PR URL}").length === 2 &&
      DEFAULT_PR_REVIEW_PROMPT.startsWith("Please review this pr: {PR URL}\nJust review for now, dont post anything yet\n") &&
      /Likelihood:/.test(DEFAULT_PR_REVIEW_PROMPT) && /Impact:/.test(DEFAULT_PR_REVIEW_PROMPT));
    check("repositories lowercase", JSON.stringify(store.getSettings().repositories) === JSON.stringify([{ repository: "example/repo", path: root }]));
    // server.js passes defaultRepositories: [] (phase 1 increment 1.6); omitted, it is empty too.
    check("no defaultRepositories: the repositories default is empty",
      JSON.stringify(createPrReviewStore({ filePath: fresh(), log: silent }).getSettings().repositories) === "[]" &&
      JSON.stringify(createPrReviewStore({ filePath: fresh(), defaultRepositories: [], log: silent }).getSettings().repositories) === "[]");
    const prompt = "literal `shell` $(never-run)\nPlease review {PR URL}";
    store.updateSettings({ provider: "claude", model: "opus", effort: "high", includeTeams: true, prompt });
    store.saveRun(run("first", { workspaceId: "workspace-one", terminalId: "terminal-one", snapshot: { headSha: "a".repeat(40) } }));
    check("file is private (0600)", (fs.statSync(filePath).mode & 0o777) === 0o600);
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    check("version stays 1; settings keys stay the strict legacy set", saved.version === 1 &&
      Object.keys(saved.settings).sort().join() === "effort,includeTeams,model,prompt,provider,repositories");
    check("new data lives in new top-level sections", ["preferences", "tracked", "skipped", "migrations"].every((key) => key in saved));
    const restored = createPrReviewStore({ filePath, log: silent });
    check("prompt bytes survive persistence", restored.getSettings().prompt === prompt);
    check("run fields survive persistence", restored.getRun("first").terminalId === "terminal-one" && restored.getRun("first").snapshot.headSha === "a".repeat(40));
    const copy = restored.getRun("first");
    copy.snapshot.headSha = "modified";
    const settings = restored.getSettings();
    settings.repositories[0].path = "/modified";
    restored.listRuns()[0].terminalId = "modified";
    restored.getPreferences().verdictPhrases.approve = "modified";
    restored.getTracked(ID).x = 1;
    check("reads are defensive copies", restored.getRun("first").snapshot.headSha === "a".repeat(40) && restored.getRun("first").terminalId === "terminal-one" &&
      restored.getSettings().repositories[0].path === root && restored.getPreferences().verdictPhrases.approve === DEFAULT_VERDICT_PHRASES.approve && !("x" in restored.getTracked(ID)));
    const input = run("second", { identityKey: "github.com:other", createdAt: "2026-09-30T13:00:00Z" });
    restored.saveRun(input);
    input.settings.prompt = "changed outside store";
    check("saved runs are copies of the input", restored.getRun("second").settings.prompt === DEFAULT_PR_REVIEW_PROMPT);
    check("listRuns filters by account, newest first", restored.listRuns("github.com:1234").map((item) => item.id).join() === "first" && restored.listRuns().map((item) => item.id).join() === "second,first");
    restored.updateRun("first", { state: "finished", resultPath: path.join(root, "review.md") });
    check("updateRun merges", restored.getRun("first").state === "finished" && restored.updateRun("missing", {}) === null);
    check("run id/account/pr are immutable; 64 KiB cap", throwsCode(() => restored.updateRun("first", { id: "changed-id" }), "invalid_run") &&
      throwsCode(() => restored.updateRun("first", { identityKey: "github.com:changed" }), "invalid_run") &&
      throwsCode(() => restored.saveRun(run("first", { prKey: "other/repo#1" })), "invalid_run") &&
      throwsCode(() => restored.saveRun(run("huge", { data: "x".repeat(65 * 1024) })), "invalid_run") && restored.getRun("huge") === null);
    const badSettings = [
      [{ provider: "bash" }, "provider"], [{ provider: "Codex" }, "provider"], [{ model: "--shell evil" }, "model"], [{ effort: "high; rm -rf /" }, "effort"],
      [{ prompt: "" }, "prompt"], [{ prompt: "x".repeat(16 * 1024 + 1) }, "prompt"], [{ includeTeams: "true" }, "includeTeams"], [{ unexpected: true }, "unexpected"],
      [{ verdictPhrases: {} }, "verdictPhrases"],
      [{ repositories: [{ repository: "owner/../repo", path: root }] }, "repositories.0.repository"],
      [{ repositories: [{ repository: "owner/repo", path: "~/relative" }] }, "repositories.0.path"],
      [{ repositories: [{ repository: "owner/repo", path: "/tmp/line\nbreak" }] }, "repositories.0.path"],
      [{ repositories: [{ repository: "Owner/Repo", path: root }, { repository: "owner/repo", path: root }] }, "repositories.1.repository"],
      [{ repositories: "nope" }, "repositories"],
    ];
    for (const [patch, field] of badSettings) check(`settings rejects ${JSON.stringify(patch).slice(0, 60)} (field ${field})`, throwsCode(() => restored.updateSettings(patch), "invalid_settings", field));
    check("invalid edits leave saved settings intact", restored.getSettings().prompt === prompt);
  }

  // --- preferences ---------------------------------------------------------------
  {
    const filePath = fresh();
    const store = createPrReviewStore({ filePath, log: silent });
    check("default preferences equal the contract's", JSON.stringify(store.getPreferences()) === JSON.stringify(DEFAULT_PREFERENCES) &&
      JSON.stringify({ verdictPhrases: DEFAULT_VERDICT_PHRASES, addOns: DEFAULT_ADD_ONS }) === JSON.stringify(DEFAULT_PREFERENCES));
    check("DEFAULT_* exports are frozen", Object.isFrozen(DEFAULT_VERDICT_PHRASES) && Object.isFrozen(DEFAULT_ADD_ONS) && Object.isFrozen(DEFAULT_ADD_ONS[0]));
    const updated = store.updatePreferences({
      verdictPhrases: { approve: "  lgtm, approve it  " },
      addOns: [...DEFAULT_PREFERENCES.addOns, { label: "check the migrations" }, { label: "Check the migrations!" }, { id: "custom", label: "x", text: "do x carefully" }],
    });
    check("a partial phrase patch keeps the other phrases (trimmed)", updated.verdictPhrases.approve === "lgtm, approve it" && updated.verdictPhrases.postFindings === DEFAULT_VERDICT_PHRASES.postFindings);
    const added = updated.addOns.slice(DEFAULT_PREFERENCES.addOns.length);
    check("add-on ids are minted from labels and made unique", added.map((a) => a.id).join() === "check-the-migrations,check-the-migrations-2,custom");
    check("add-on text defaults to its label", added[0].text === "check the migrations" && added[2].text === "do x carefully");
    check("preferences persist", JSON.stringify(createPrReviewStore({ filePath, log: silent }).getPreferences()) === JSON.stringify(updated));
    const bad = [
      [{ verdictPhrases: { approve: "approve\x1b[201~\rrm -rf" } }, "verdictPhrases.approve"],
      [{ verdictPhrases: { postFindings: "line one\nline two" } }, "verdictPhrases.postFindings"],
      [{ verdictPhrases: { reReview: "trailing return\r" } }, "verdictPhrases.reReview"],
      [{ verdictPhrases: { approve: "tab\there" } }, "verdictPhrases.approve"],
      [{ verdictPhrases: { approve: "del\x7f" } }, "verdictPhrases.approve"],
      [{ verdictPhrases: { approve: "   " } }, "verdictPhrases.approve"],
      [{ verdictPhrases: { approve: "x".repeat(501) } }, "verdictPhrases.approve"],
      [{ verdictPhrases: { merge: "merge it" } }, "verdictPhrases.merge"],
      [{ verdictPhrases: "approve" }, "verdictPhrases"],
      [{ addOns: Array.from({ length: 13 }, (_, i) => ({ label: `a${i}` })) }, "addOns"],
      [{ addOns: [{ label: "x".repeat(61) }] }, "addOns.0.label"],
      [{ addOns: [{ label: "ok", text: "two\nlines" }] }, "addOns.0.text"],
      [{ addOns: [{ id: "Bad Id", label: "ok" }] }, "addOns.0.id"],
      [{ addOns: [{ id: "same", label: "a" }, { id: "same", label: "b" }] }, "addOns"],
      [{ addOns: [null] }, "addOns.0.label"],
      [{ prompt: "settings belong elsewhere" }, "prompt"],
    ];
    for (const [patch, field] of bad) check(`preferences reject ${JSON.stringify(patch).slice(0, 70)} (field ${field})`, throwsCode(() => store.updatePreferences(patch), "invalid_settings", field));
    check("rejected patches change nothing", JSON.stringify(store.getPreferences()) === JSON.stringify(updated));
    check("validatePhrase trims, enforces length and control characters", validatePhrase(" ok ") === "ok" && validatePhrase("x".repeat(500)).length === 500 &&
      throwsCode(() => validatePhrase("x".repeat(61), { max: 60, field: "f" }), "invalid_settings", "f") &&
      throwsCode(() => validatePhrase("\x1b"), "invalid_settings", "phrase") && throwsCode(() => validatePhrase(5), "invalid_settings"));
  }

  // --- malformed new sections fall back without quarantine ----------------------------
  {
    const filePath = fresh();
    const legacyRun = run(`review_${uuid(1)}`, { identityKey: ID, prKey: "acme/app#1", state: "finished" });
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1, settings: { provider: "codex", model: "", effort: "", prompt: "custom {PR URL}", includeTeams: false, repositories: [] }, runs: [legacyRun],
      preferences: { verdictPhrases: { approve: "bad\x1b", postFindings: "post them", reReview: 7 }, addOns: [{ label: "\n" }] },
      tracked: { [ID]: { "acme/app#1": { lastRequestedAt: "not a date", absentPolls: -3, requestedBy: "bad login!", pull: "x", ignoredAt: "soon", note: "kept" }, "Bad/Key#1": {}, "acme/app#2": 5 }, "bad\nid": {} },
      skipped: { [ID]: { "acme/app#1": "2026-10-01T00:00:00Z", "acme/app#2": "never" } },
      migrations: { "reviews-redesign-1": "2026-10-01T00:00:00Z", "BAD NAME": "2026-10-01T00:00:00Z" },
    }));
    const store = createPrReviewStore({ filePath, log: silent });
    check("malformed sections never quarantine the file", !quarantined(filePath));
    check("settings and runs survive a malformed new section", store.getSettings().prompt === "custom {PR URL}" && store.getRun(legacyRun.id)?.state === "finished");
    const prefs = store.getPreferences();
    check("phrases: valid kept, invalid defaulted per kind", prefs.verdictPhrases.postFindings === "post them" && prefs.verdictPhrases.approve === DEFAULT_VERDICT_PHRASES.approve && prefs.verdictPhrases.reReview === DEFAULT_VERDICT_PHRASES.reReview);
    check("invalid add-ons fall back to the defaults", JSON.stringify(prefs.addOns) === JSON.stringify(DEFAULT_ADD_ONS));
    const tracked = store.getTracked(ID);
    check("tracked: bad keys dropped, bad fields neutralized, extra fields kept", Object.keys(tracked).join() === "acme/app#1" &&
      tracked["acme/app#1"].lastRequestedAt === null && tracked["acme/app#1"].absentPolls === 0 && tracked["acme/app#1"].requestedBy === null &&
      tracked["acme/app#1"].pull === null && tracked["acme/app#1"].ignoredAt === null && tracked["acme/app#1"].note === "kept");
    check("skipped: invalid times dropped", JSON.stringify(store.getSkipped(ID)) === JSON.stringify({ "acme/app#1": "2026-10-01T00:00:00Z" }));
    check("migrations: valid markers kept", store.hasMigration("reviews-redesign-1") && !store.hasMigration("BAD NAME"));
    for (const broken of [{ preferences: "x", tracked: [], skipped: 4, migrations: null }]) {
      const other = fresh();
      fs.writeFileSync(other, JSON.stringify({ version: 1, settings: {}, runs: [], ...broken }));
      const loaded = createPrReviewStore({ filePath: other, log: silent });
      check("whole-section garbage → defaults, no quarantine", !quarantined(other) && JSON.stringify(loaded.getPreferences()) === JSON.stringify(DEFAULT_PREFERENCES) &&
        JSON.stringify(loaded.getTracked(ID)) === "{}" && !loaded.hasMigration("reviews-redesign-1"));
    }
    const oldDefault = fresh();
    fs.writeFileSync(oldDefault, JSON.stringify({ version: 1, settings: { provider: "codex", model: "", effort: "", prompt: "Please review this pr: {PR URL}\nJust review for now, dont post anything yet", includeTeams: false, repositories: [] }, runs: [] }));
    const upgraded = createPrReviewStore({ filePath: oldDefault, log: silent });
    check("a saved previous default loads as the current default", upgraded.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT);
    upgraded.updateSettings({ includeTeams: true });
    check("the upgraded default persists on the next save", JSON.parse(fs.readFileSync(oldDefault, "utf8")).settings.prompt === DEFAULT_PR_REVIEW_PROMPT);
    // 2026-10-15: the default prompt questions the premise itself, so the old
    // default add-on list's unedited "question the premise" retires with it.
    const OCT12_DEFAULT = "Please review this pr: {PR URL}\nJust review for now, dont post anything yet\nFor each finding, also say:\n" +
      "- Likelihood: how likely it is to actually happen (high / medium / low), and what has to be true for it to happen\n" +
      "- Impact: what goes wrong if it does happen, who or what it affects, and how bad that is";
    const PREMISE = { id: "premise", label: "question the premise", text: "question the premise" };
    const OLD_ADD_ONS = [DEFAULT_ADD_ONS[0], PREMISE, ...DEFAULT_ADD_ONS.slice(1)];
    const withSaved = (prompt, addOns) => {
      const file = fresh();
      fs.writeFileSync(file, JSON.stringify({ version: 1, settings: { provider: "codex", model: "", effort: "", prompt, includeTeams: false, repositories: [] }, preferences: { verdictPhrases: DEFAULT_VERDICT_PHRASES, addOns }, runs: [] }));
      return { file, store: createPrReviewStore({ filePath: file, log: silent }) };
    };
    check("the default prompt questions the premise", /premise/i.test(DEFAULT_PR_REVIEW_PROMPT) && !DEFAULT_ADD_ONS.some((addOn) => addOn.id === "premise"));
    const retired = withSaved(OCT12_DEFAULT, OLD_ADD_ONS);
    check("the 2026-10-12 default loads as the current default", retired.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT);
    check("with the default prompt, the unedited premise add-on is retired", JSON.stringify(retired.store.getPreferences().addOns) === JSON.stringify(DEFAULT_ADD_ONS));
    retired.store.updateSettings({ includeTeams: true });
    check("the retirement persists on the next save", JSON.stringify(JSON.parse(fs.readFileSync(retired.file, "utf8")).preferences.addOns) === JSON.stringify(DEFAULT_ADD_ONS));
    const customAddOns = [...OLD_ADD_ONS, { id: "migrations", label: "check the migrations", text: "check the migrations" }];
    check("a customized list loses only the unedited premise add-on", JSON.stringify(withSaved(DEFAULT_PR_REVIEW_PROMPT, customAddOns).store.getPreferences().addOns) ===
      JSON.stringify(customAddOns.filter((addOn) => addOn.id !== "premise")));
    check("beside a customized prompt the premise add-on loads as saved", JSON.stringify(withSaved("custom {PR URL}", OLD_ADD_ONS).store.getPreferences().addOns) === JSON.stringify(OLD_ADD_ONS));
    const editedPremise = [{ ...PREMISE, text: "question the premise hard" }, ...DEFAULT_ADD_ONS];
    check("an edited premise add-on loads as saved", JSON.stringify(withSaved(DEFAULT_PR_REVIEW_PROMPT, editedPremise).store.getPreferences().addOns) === JSON.stringify(editedPremise));
    const corruptPath = fresh("corrupt.json");
    fs.writeFileSync(corruptPath, "{broken");
    check("a structurally unparseable file is still quarantined", createPrReviewStore({ filePath: corruptPath, log: silent }).getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT && quarantined(corruptPath));
    // A newer version (2) is no longer quarantined: see the load-path block below.
  }

  // --- the state-files.js load path (2.2b) ------------------------------------------
  {
    const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const quarantinesOf = (file) => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));
    const withProblems = (filePath, options = {}) => {
      const problems = [];
      const store = createPrReviewStore({ filePath, log: silent, onStateProblem: (problem) => problems.push(problem), ...options });
      return { store, problems };
    };
    const settingsOf = (extra = {}) => ({ provider: "codex", model: "", effort: "", prompt: "custom {PR URL}", includeTeams: false, repositories: [], ...extra });
    const describe = (problems) => JSON.stringify(problems.map((p) => [p.code, p.name, p.version, p.supported, p.mode, p.detail]));

    // A newer version's file: served, a change answers ok in memory, the file
    // is never written and never moved aside.
    const newerPath = fresh("newer.json");
    fs.writeFileSync(newerPath, JSON.stringify({ version: 2, settings: {}, runs: [], futureTop: 1 }));
    const newerSha = sha(newerPath);
    const newerMtime = fs.statSync(newerPath).mtimeMs;
    const newer = withProblems(newerPath);
    check("newer: a v2 file is served (the default prompt) read-only, not quarantined",
      newer.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT && newer.store.isReadOnly() === true && quarantinesOf(newerPath).length === 0);
    const changed = newer.store.updateSettings({ includeTeams: true });
    newer.store.markMigration("reviews-redesign-1", "2026-10-01T00:00:00Z");
    newer.store.saveRun(run("newer-run", { identityKey: ID }));
    newer.store.upsertTracked(ID, "acme/app#1", { lastRequestedAt: "2026-10-01T00:00:00Z" });
    check("newer: changes answer ok and hold in memory; the file is unwritten (bytes and mtime)",
      changed.includeTeams === true && newer.store.getSettings().includeTeams === true && newer.store.hasMigration("reviews-redesign-1") &&
        newer.store.getRun("newer-run") !== null && "acme/app#1" in newer.store.getTracked(ID) &&
        sha(newerPath) === newerSha && fs.statSync(newerPath).mtimeMs === newerMtime && quarantinesOf(newerPath).length === 0);
    check("newer: one newer problem (v2, this one reads v1, readOnly) under the row name, no legacy card key",
      newer.problems.length === 1 && newer.problems[0].code === "newer" && newer.problems[0].name === "pr-reviews" &&
        newer.problems[0].cardKey === undefined && newer.problems[0].version === 2 && newer.problems[0].supported === 1 &&
        newer.problems[0].mode === "readOnly", describe(newer.problems));
    // A newer shape this version can't read: served as defaults, still untouched.
    for (const [label, body] of [
      ["settings: []", { version: 2, settings: [], runs: [] }],
      ["a known setting's unknown value (a future provider)", { version: 2, settings: { provider: "future-agent" }, runs: [] }],
    ]) {
      const file = fresh();
      fs.writeFileSync(file, JSON.stringify(body));
      const before = sha(file);
      const loaded = withProblems(file);
      loaded.store.updateSettings({ includeTeams: true });
      check(`newer with ${label}: served defaults, unwritten and in place, one newer problem`,
        loaded.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT && loaded.store.isReadOnly() === true && sha(file) === before &&
          quarantinesOf(file).length === 0 && loaded.problems.length === 1 && loaded.problems[0].code === "newer", describe(loaded.problems));
    }

    // A current file with keys this version doesn't know: kept on disk at
    // every level they live at, never served, never fatal.
    const tripPath = fresh("unknown-keys.json");
    const tripRun = run(`review_${uuid(40)}`, { identityKey: ID, prKey: "acme/app#40", state: "finished", futureRunField: { kept: true } });
    fs.writeFileSync(tripPath, JSON.stringify({
      version: 1,
      futureSection: { rows: ["as", "written"] },
      settings: settingsOf({ futureSetting: "on" }),
      preferences: { futurePref: 7, verdictPhrases: { ...DEFAULT_VERDICT_PHRASES, futureKind: "merge it" }, addOns: DEFAULT_ADD_ONS },
      runs: [tripRun],
    }));
    const trip = withProblems(tripPath);
    check("unknown keys: a current file loads with no problem, not read-only, not moved aside (an unknown settings key no longer quarantines)",
      trip.problems.length === 0 && quarantinesOf(tripPath).length === 0 && trip.store.isReadOnly() === false &&
        trip.store.getSettings().prompt === "custom {PR URL}" && trip.store.getRun(tripRun.id)?.futureRunField?.kept === true, describe(trip.problems));
    check("unknown keys: getSettings and getPreferences answer known keys only",
      Object.keys(trip.store.getSettings()).sort().join() === "effort,includeTeams,model,prompt,provider,repositories" &&
        Object.keys(trip.store.getPreferences()).sort().join() === "addOns,verdictPhrases" &&
        Object.keys(trip.store.getPreferences().verdictPhrases).sort().join() === Object.keys(DEFAULT_VERDICT_PHRASES).sort().join());
    trip.store.updateSettings({ model: "x" });
    const tripDisk = JSON.parse(fs.readFileSync(tripPath, "utf8"));
    check("unknown keys: after a settings change all four are on disk, the unknown section in its place",
      Object.keys(tripDisk).join() === "version,futureSection,settings,preferences,runs,tracked,skipped,migrations" && tripDisk.version === 1 &&
        JSON.stringify(tripDisk.futureSection) === JSON.stringify({ rows: ["as", "written"] }) &&
        tripDisk.settings.futureSetting === "on" && tripDisk.settings.model === "x" && tripDisk.preferences.futurePref === 7 &&
        tripDisk.preferences.verdictPhrases.futureKind === "merge it" && tripDisk.runs[0]?.futureRunField?.kept === true,
      Object.keys(tripDisk).join());
    check("unknown keys: a request still can't set them (invalid_settings)",
      throwsCode(() => trip.store.updateSettings({ futureSetting: 1 }), "invalid_settings", "futureSetting") &&
        throwsCode(() => trip.store.updatePreferences({ futurePref: 1 }), "invalid_settings", "futurePref") &&
        throwsCode(() => trip.store.updatePreferences({ verdictPhrases: { futureKind: "x" } }), "invalid_settings", "verdictPhrases.futureKind") &&
        JSON.parse(fs.readFileSync(tripPath, "utf8")).settings.futureSetting === "on");
    trip.store.updatePreferences({ verdictPhrases: { approve: "ship it" } });
    const reloaded = withProblems(tripPath);
    reloaded.store.upsertTracked(ID, "acme/app#40", { lastRequestedAt: "2026-10-01T00:00:00Z" });
    const tripAgain = JSON.parse(fs.readFileSync(tripPath, "utf8"));
    check("unknown keys: a preference change and a reload keep them; the known values change",
      tripAgain.preferences.verdictPhrases.approve === "ship it" && tripAgain.preferences.verdictPhrases.futureKind === "merge it" &&
        tripAgain.preferences.futurePref === 7 && tripAgain.settings.futureSetting === "on" && tripAgain.futureSection?.rows?.length === 2 &&
        "acme/app#40" in tripAgain.tracked[ID] && reloaded.store.getPreferences().verdictPhrases.approve === "ship it" &&
        !("futureKind" in reloaded.store.getPreferences().verdictPhrases) && reloaded.problems.length === 0);
    // Without unknown keys a load and save is byte-for-byte what the store wrote.
    const plainPath = fresh();
    const plain = createPrReviewStore({ filePath: plainPath, log: silent });
    plain.saveRun(run("plain", { identityKey: ID }));
    plain.updatePreferences({ verdictPhrases: { approve: "lgtm" } });
    const plainSha = sha(plainPath);
    createPrReviewStore({ filePath: plainPath, log: silent }).updateSettings({ model: "" });
    check("no unknown keys: a reload's rewrite is byte-identical", sha(plainPath) === plainSha);

    // Moved aside with one corrupt problem: unparseable, version-less, a known
    // setting with a value this version doesn't know, not a regular file.
    for (const [label, write, detail] of [
      ["unparseable JSON", (file) => fs.writeFileSync(file, "{broken"), "is not valid JSON"],
      ["a version-less file (minVersion 1)", (file) => fs.writeFileSync(file, JSON.stringify({ settings: {}, runs: [] })), "has an unrecognised version"],
      ["a current file with a future provider", (file) => fs.writeFileSync(file, JSON.stringify({ version: 1, settings: { provider: "future-agent" }, runs: [] })), "has invalid settings"],
      ["a current file with an invalid run", (file) => fs.writeFileSync(file, JSON.stringify({ version: 1, settings: {}, runs: [{ id: "no-identity" }] })), "has an invalid run"],
      ["a directory in its place", (file) => fs.mkdirSync(file), "is not a regular file"],
    ]) {
      const file = fresh();
      write(file);
      const original = fs.statSync(file).isFile() ? fs.readFileSync(file) : null;
      const loaded = withProblems(file);
      const moved = quarantinesOf(file);
      const problem = loaded.problems[0];
      check(`quarantine: ${label} is moved aside (kept as written) with one corrupt pr-reviews problem`,
        !fs.existsSync(file) && moved.length === 1 && (original === null || fs.readFileSync(path.join(path.dirname(file), moved[0])).equals(original)) &&
          loaded.problems.length === 1 && problem.code === "corrupt" && problem.name === "pr-reviews" && problem.cardKey === undefined &&
          problem.detail === detail && path.basename(problem.quarantinedTo || "") === moved[0] &&
          loaded.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT && loaded.store.isReadOnly() === false, describe(loaded.problems));
      loaded.store.updateSettings({ includeTeams: true });
      check(`quarantine: after ${label} the store writes a fresh file`, JSON.parse(fs.readFileSync(file, "utf8")).settings.includeTeams === true);
    }

    // Data that validates but can't be applied (two runs of one PR with a
    // createdAt Date.parse throws on, pruned at maxRuns 1): a current file is
    // moved aside; a newer one is served empty where it is. Self-test: the
    // value really does make Date.parse throw.
    let parseThrows = false;
    try { Date.parse(JSON.parse('{"toString":1}')); } catch { parseThrows = true; }
    const hostileRuns = [run("hostile-a", { createdAt: { toString: 1 } }), run("hostile-b", { createdAt: { toString: 1 } })];
    const hostile = fresh();
    fs.writeFileSync(hostile, JSON.stringify({ version: 1, settings: settingsOf(), runs: hostileRuns }));
    const hostileLoaded = withProblems(hostile, { maxRuns: 1 });
    check("unusable: a current file that can't be applied starts empty and is moved aside with a corrupt problem",
      parseThrows && hostileLoaded.store.listRuns().length === 0 && hostileLoaded.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT &&
        quarantinesOf(hostile).length === 1 && hostileLoaded.problems.length === 1 && hostileLoaded.problems[0].code === "corrupt" &&
        hostileLoaded.problems[0].detail === "could not be loaded (TypeError)", describe(hostileLoaded.problems));
    const hostileNewer = fresh();
    fs.writeFileSync(hostileNewer, JSON.stringify({ version: 2, settings: settingsOf(), runs: hostileRuns }));
    const hostileNewerSha = sha(hostileNewer);
    const hostileNewerLoaded = withProblems(hostileNewer, { maxRuns: 1 });
    hostileNewerLoaded.store.updateSettings({ includeTeams: true });
    check("unusable: a newer one starts empty, read-only, unwritten and in place (one newer problem only)",
      hostileNewerLoaded.store.listRuns().length === 0 && hostileNewerLoaded.store.isReadOnly() === true && sha(hostileNewer) === hostileNewerSha &&
        quarantinesOf(hostileNewer).length === 0 && hostileNewerLoaded.problems.length === 1 && hostileNewerLoaded.problems[0].code === "newer",
      describe(hostileNewerLoaded.problems));

    // Memory only, the file untouched, no problem: over the 16 MiB read limit
    // (a sparse file), or a stat that fails (EACCES: the folder is unsearchable;
    // the old store threw here and crashed the boot).
    const warnings = [];
    const warnLog = { warn: (...args) => warnings.push(args.join(" ")) };
    const big = fresh();
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 16 * 1024 * 1024 + 1);
    const bigStat = fs.statSync(big);
    const bigLoaded = withProblems(big, { log: warnLog });
    bigLoaded.store.updateSettings({ includeTeams: true });
    const bigAfter = fs.statSync(big);
    check("memory only: a file over the 16 MiB read limit is untouched (size, mtime), never moved, no problem; changes hold in memory",
      bigAfter.size === bigStat.size && bigAfter.mtimeMs === bigStat.mtimeMs && quarantinesOf(big).length === 0 && bigLoaded.problems.length === 0 &&
        bigLoaded.store.getSettings().includeTeams === true && bigLoaded.store.isReadOnly() === false &&
        warnings.some((w) => w.includes("over the 16 MiB read limit")), warnings.join(" | "));
    fs.rmSync(big);
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      check("memory only: an unstatable file (skipped: root ignores folder permissions)", true);
    } else {
      const lockedDir = path.join(root, "locked");
      fs.mkdirSync(lockedDir);
      const lockedPath = path.join(lockedDir, "reviews.json");
      const lockedText = JSON.stringify({ version: 1, settings: settingsOf(), runs: [] });
      fs.writeFileSync(lockedPath, lockedText);
      fs.chmodSync(lockedDir, 0o000);
      let locked;
      let lockedError = null;
      try {
        locked = withProblems(lockedPath, { log: warnLog });
        locked.store.updateSettings({ includeTeams: true });
      } catch (error) {
        lockedError = error;
      } finally {
        fs.chmodSync(lockedDir, 0o700);
      }
      check("memory only: a file it can't stat (EACCES) no longer crashes the store; defaults served, changes in memory, the file untouched, no problem",
        lockedError === null && locked.store.getSettings().prompt === DEFAULT_PR_REVIEW_PROMPT && locked.store.getSettings().includeTeams === true &&
          fs.readFileSync(lockedPath, "utf8") === lockedText && quarantinesOf(lockedPath).length === 0 && locked.problems.length === 0 &&
          warnings.some((w) => w.includes("is unavailable (EACCES)")), lockedError?.message || warnings.join(" | "));
    }

    // A file it can stat and chmod but not read (an ACL that denies read; an
    // EIO behaves alike): memory only, never moved aside, no problem. And a
    // file it can read but not chmod (an immutable flag; a root-owned copy
    // alike): it loads as written, a warning only. Both need darwin's chmod +a
    // and chflags, and a non-root user.
    if (process.platform !== "darwin" || (typeof process.getuid === "function" && process.getuid() === 0)) {
      check("memory only: a file it can't read (skipped: needs darwin ACLs and a non-root user)", true);
      check("a readable file whose chmod fails still loads (skipped: needs darwin chflags and a non-root user)", true);
    } else {
      const deniedPath = fresh("denied.json");
      const deniedText = JSON.stringify({ version: 1, settings: settingsOf({ model: "acl-model" }), runs: [] });
      fs.writeFileSync(deniedPath, deniedText, { mode: 0o600 });
      execFileSync("chmod", ["+a", "everyone deny read", deniedPath]);
      let denied;
      let deniedError = null;
      try {
        denied = withProblems(deniedPath, { log: warnLog });
        denied.store.updateSettings({ includeTeams: true });
      } catch (error) {
        deniedError = error;
      } finally {
        // The current code moved it aside: clear the ACL wherever it went.
        for (const name of [path.basename(deniedPath), ...quarantinesOf(deniedPath)]) {
          try { execFileSync("chmod", ["-N", path.join(root, name)], { stdio: "ignore" }); } catch { /* already gone */ }
        }
      }
      check("memory only: a file it can stat and chmod but not read (EACCES) stays in place, never moved aside; defaults served, changes in memory, no problem",
        deniedError === null && denied.store.getSettings().model === "" && denied.store.getSettings().includeTeams === true &&
          denied.store.isReadOnly() === false && fs.readFileSync(deniedPath, "utf8") === deniedText && quarantinesOf(deniedPath).length === 0 &&
          denied.problems.length === 0 && warnings.some((w) => w.includes("denied.json is unavailable (EACCES)")),
        deniedError?.message || `${describe(denied.problems)} ${warnings.join(" | ")}`);

      const frozenPath = fresh("frozen.json");
      const frozenText = JSON.stringify({ version: 1, settings: settingsOf({ model: "frozen-model" }), runs: [] });
      fs.writeFileSync(frozenPath, frozenText);
      fs.chmodSync(frozenPath, 0o644);
      execFileSync("chflags", ["uchg", frozenPath]);
      let frozen;
      let frozenError = null;
      try {
        frozen = withProblems(frozenPath, { log: warnLog });
      } catch (error) {
        frozenError = error;
      } finally {
        execFileSync("chflags", ["nouchg", frozenPath]);
      }
      check("a readable file whose chmod fails (EPERM) loads its settings with a warning; never moved aside, no problem",
        frozenError === null && frozen.store.getSettings().model === "frozen-model" && frozen.store.isReadOnly() === false &&
          fs.readFileSync(frozenPath, "utf8") === frozenText && quarantinesOf(frozenPath).length === 0 && frozen.problems.length === 0 &&
          warnings.some((w) => w.includes("could not tighten frozen.json to 0600 (EPERM)")),
        frozenError?.message || `${describe(frozen.problems)} ${warnings.join(" | ")}`);
      // Writable again (the flag cleared): the next change writes it, 0600.
      if (frozen) frozen.store.updateSettings({ includeTeams: true });
      check("its next change writes the file, 0600",
        (fs.statSync(frozenPath).mode & 0o777) === 0o600 && JSON.parse(fs.readFileSync(frozenPath, "utf8")).settings.includeTeams === true);
    }
  }

  // --- tracked / skipped / migrations API --------------------------------------
  {
    const filePath = fresh();
    const store = createPrReviewStore({ filePath, log: silent });
    const first = store.upsertTracked(ID, "acme/app#12794", { firstRequestedAt: "2026-10-01T10:00:00Z", lastRequestedAt: "2026-10-01T10:00:00Z", requestedBy: "dex-acme", pull: { title: "t", headSha: "a".repeat(40) } });
    check("upsertTracked(identity, prKey, patch) creates an entry", first["acme/app#12794"].requestedBy === "dex-acme");
    store.upsertTracked(ID, { "acme/app#12794": { firstRequestedAt: "2026-10-01T12:00:00Z", lastRequestedAt: "2026-10-01T12:00:00Z", absentPolls: 0 }, "acme/app#12795": { lastRequestedAt: "2026-10-01T12:00:00Z" } });
    const tracked = store.getTracked(ID);
    check("batch upsert merges and keeps the earliest firstRequestedAt", tracked["acme/app#12794"].firstRequestedAt === "2026-10-01T10:00:00Z" &&
      tracked["acme/app#12794"].lastRequestedAt === "2026-10-01T12:00:00Z" && tracked["acme/app#12794"].pull.title === "t" && "acme/app#12795" in tracked);
    check("tracked is per account", JSON.stringify(store.getTracked(OTHER)) === "{}");
    check("upsertTracked rejects a non-lowercase key, a bad account, oversize data", throwsCode(() => store.upsertTracked(ID, "Acme/APP#1", {}), "invalid_tracked") &&
      throwsCode(() => store.upsertTracked("", "acme/app#1", {}), "invalid_tracked") && throwsCode(() => store.upsertTracked(ID, "acme/app#1", { pull: { body: "x".repeat(17_000) } }), "invalid_tracked") &&
      throwsCode(() => store.upsertTracked(ID, "acme/app#1", "nope"), "invalid_tracked"));
    store.upsertTracked(ID, "acme/app#12794", { ignoredAt: "2026-10-01T12:10:00Z" });
    const ignored = store.getTracked(ID)["acme/app#12794"];
    store.upsertTracked(ID, "acme/app#12794", { ignoredAt: null });
    check("ignoredAt patches onto a tracked entry and clears with null", ignored.ignoredAt === "2026-10-01T12:10:00Z" && ignored.pull.title === "t" &&
      store.getTracked(ID)["acme/app#12794"].ignoredAt === null);
    store.setSkipped(ID, "acme/app#12795", "2026-10-01T12:30:00Z");
    check("setSkipped stores a normalized ISO watermark", store.getSkipped(ID)["acme/app#12795"] === "2026-10-01T12:30:00.000Z");
    check("setSkipped rejects a non-time", throwsCode(() => store.setSkipped(ID, "acme/app#12795", "later"), "invalid_tracked"));
    check("untrack removes tracked + skip watermark and counts", store.untrack(ID, ["acme/app#12795", "acme/app#404"]) === 1 &&
      !("acme/app#12795" in store.getTracked(ID)) && !("acme/app#12795" in store.getSkipped(ID)) && store.untrack(ID, "acme/app#404") === 0);
    store.setSkipped(ID, "acme/app#12794", "2026-10-01T12:30:00Z");
    store.setSkipped(ID, "acme/app#12794", null);
    check("setSkipped(null) clears", JSON.stringify(store.getSkipped(ID)) === "{}");
    check("migrations: mark/has persist", !store.hasMigration("reviews-redesign-1") && store.markMigration("reviews-redesign-1", "2026-10-01T00:00:00Z") &&
      createPrReviewStore({ filePath, log: silent }).hasMigration("reviews-redesign-1") && throwsCode(() => store.markMigration("Bad Name"), "invalid_migration"));
    const reloaded = createPrReviewStore({ filePath, log: silent });
    check("tracked persists", reloaded.getTracked(ID)["acme/app#12794"].firstRequestedAt === "2026-10-01T10:00:00Z");

    // Cap 200 per account: LRU by lastRequestedAt, never the PR whose current run is live.
    const capped = createPrReviewStore({ filePath: fresh(), log: silent });
    const minute = (n) => new Date(Date.parse("2026-10-01T00:00:00Z") + n * 60_000).toISOString();
    const batch = {};
    for (let n = 1; n <= 200; n += 1) batch[`acme/app#${n}`] = { lastRequestedAt: minute(n) };
    capped.upsertTracked(ID, batch);
    capped.saveRun(run(`review_${uuid(2)}`, { identityKey: ID, prKey: "acme/app#1", terminalId: uuid(900) }));
    capped.setTerminalLiveness((id) => id === uuid(900));
    capped.upsertTracked(ID, { "acme/app#201": { lastRequestedAt: minute(500) }, "acme/app#202": { lastRequestedAt: minute(501) } });
    const keys = Object.keys(capped.getTracked(ID));
    check("tracked cap 200: oldest evicted, live-run PR pinned", keys.length === 200 && keys.includes("acme/app#1") && !keys.includes("acme/app#2") && !keys.includes("acme/app#3") && keys.includes("acme/app#202"));
  }

  // --- runs: legacy state, caps, current run, terminal ids -----------------------
  {
    const derived = ["launching", "reviewing", "asking", "posting", "posting-late", "ready", "matched", "acked", "disagrees", "gone", "codex-exited", "closed", "didnt-start"];
    const map = Object.fromEntries(derived.map((state) => [state, legacyRunState(state)]));
    check("legacyRunState maps every derived state onto the legacy enum", JSON.stringify(map) === JSON.stringify({
      launching: "running", reviewing: "running", asking: "running", posting: "running", "posting-late": "finished", ready: "finished", matched: "finished",
      acked: "finished", disagrees: "finished", gone: "interrupted", "codex-exited": "interrupted", closed: "interrupted", "didnt-start": "failed",
    }) && ["preparing", "running", "waiting", "finished", "failed", "interrupted"].every((state) => legacyRunState(state) === state) && legacyRunState("bogus") === "interrupted");
    const store = createPrReviewStore({ filePath: fresh(), log: silent });
    check("a derived state is never persisted", throwsCode(() => store.saveRun(run("derived", { state: "ready" })), "invalid_run") && store.getRun("derived") === null);
    const long = store.saveRun(run(`review_${uuid(3)}`, {
      turns: Array.from({ length: 60 }, (_, i) => ({ seq: i + 1, kind: "review" })), verdictHistory: Array.from({ length: 25 }, (_, i) => ({ i })),
      previousTerminalIds: Array.from({ length: 30 }, (_, i) => uuid(i)), clientRequests: Array.from({ length: 21 }, (_, i) => ({ id: `r${i}` })),
    }));
    check("run sub-arrays are capped, newest kept (turns 50, verdictHistory 20, previousTerminalIds 20, clientRequests 20)",
      long.turns.length === 50 && long.turns[0].seq === 11 && long.verdictHistory.length === 20 && long.previousTerminalIds.length === 20 &&
      long.previousTerminalIds[0] === uuid(10) && long.clientRequests.length === 20 && long.clientRequests[19].id === "r20");
    const at = (n) => `2026-10-01T0${n}:00:00Z`;
    const pr = "acme/app#12795";
    const saved = store.saveRuns([
      run("old", { identityKey: ID, prKey: pr, createdAt: at(1), terminalId: uuid(11), supersededBy: "newer" }),
      run("newer", { identityKey: ID, prKey: pr, createdAt: at(2), terminalId: uuid(12), previousTerminalIds: [uuid(11), uuid(10)] }),
      run("other-account", { identityKey: OTHER, prKey: pr, createdAt: at(3), terminalId: uuid(13) }),
    ]);
    check("saveRuns writes a batch", saved.length === 3 && store.getRun("old").supersededBy === "newer");
    check("currentRunFor skips superseded runs", store.currentRunFor(ID, pr)?.id === "newer" && store.currentRunFor(OTHER, pr)?.id === "other-account" && store.currentRunFor(ID, "acme/app#1") === null);
    check("currentRunFor also accepts (prKey, identityKey)", store.currentRunFor(pr, ID)?.id === "newer");
    store.saveRun(run("newest-superseded", { identityKey: ID, prKey: pr, createdAt: at(4), supersededBy: "newer" }));
    check("a newer but superseded run is not current", store.currentRunFor(ID, pr)?.id === "newer");
    const grouped = store.listRunsByPr(ID);
    check("listRunsByPr groups the account's runs newest first", Object.keys(grouped).length === 1 && grouped[pr].map((r) => r.id).join() === "newest-superseded,newer,old");
    check("currentRunsByPr maps each PR to its current run", JSON.stringify(Object.keys(store.currentRunsByPr(ID))) === JSON.stringify([pr]) && store.currentRunsByPr(ID)[pr].id === "newer");
    const ids = new Set(store.allTerminalIds());
    check("allTerminalIds covers current + previous terminals of every run/account", [uuid(10), uuid(11), uuid(12), uuid(13)].every((id) => ids.has(id)) && ids.has(uuid(29)));
    check("saveRuns rejects duplicates atomically", throwsCode(() => store.saveRuns([run("dup"), run("dup")]), "invalid_run") && store.getRun("dup") === null);
  }

  // --- pruning ---------------------------------------------------------------------
  {
    const capped = createPrReviewStore({ filePath: fresh(), maxRuns: 2, log: silent });
    capped.saveRun(run("old-active", { createdAt: 1 }));
    capped.saveRun(run("old-finished", { state: "finished", createdAt: 2 }));
    capped.saveRun(run("new-finished", { state: "interrupted", createdAt: 3 }));
    check("legacy: oldest finished run evicted first, active kept", capped.getRun("old-finished") === null && !!capped.getRun("old-active"));
    capped.saveRun(run("new-active", { createdAt: 4 }));
    capped.saveRun(run("newest-active", { createdAt: 5 }));
    check("legacy: active runs are never evicted for the count cap", capped.listRuns().length === 3 && capped.getRun("new-finished") === null);

    const store = createPrReviewStore({ filePath: fresh(), maxRuns: 4, log: silent });
    store.upsertTracked(ID, { "acme/app#1": { lastRequestedAt: "2026-10-01T00:00:00Z" } });
    store.setTerminalLiveness((id) => id === uuid(77));
    store.saveRuns([
      run("tracked-current", { identityKey: ID, prKey: "acme/app#1", state: "finished", createdAt: 1 }),
      run("live-finished", { identityKey: ID, prKey: "acme/app#2", state: "finished", createdAt: 2, terminalId: uuid(77) }),
      run("plain-finished", { identityKey: ID, prKey: "acme/app#3", state: "finished", createdAt: 3 }),
      run("closed", { identityKey: ID, prKey: "acme/app#4", state: "interrupted", phase: "closed", createdAt: 4 }),
    ]);
    store.saveRun(run("superseded", { identityKey: ID, prKey: "acme/app#3", state: "running", createdAt: 5, supersededBy: "plain-finished" }));
    check("superseded runs are evicted first (even newer, even legacy-active)", store.getRun("superseded") === null && store.listRuns().length === 4);
    store.saveRun(run("fresh-1", { identityKey: ID, prKey: "acme/app#5", state: "finished", createdAt: 6 }));
    check("then closed runs", store.getRun("closed") === null && !!store.getRun("plain-finished"));
    store.saveRun(run("fresh-2", { identityKey: ID, prKey: "acme/app#6", state: "finished", createdAt: 7 }));
    check("then the oldest unprotected finished run; tracked-current and live-terminal runs survive",
      store.getRun("plain-finished") === null && !!store.getRun("tracked-current") && !!store.getRun("live-finished") && store.listRuns().length === 4);
  }

  // --- write failures roll back ---------------------------------------------------
  {
    const failureDirectory = path.join(root, "write-failure");
    const failurePath = path.join(failureDirectory, "state.json");
    const failing = createPrReviewStore({ filePath: failurePath, log: silent });
    failing.saveRun(run("keep"));
    fs.renameSync(failureDirectory, `${failureDirectory}-saved`);
    fs.writeFileSync(failureDirectory, "blocks mkdir");
    let threw = 0;
    for (const fn of [() => failing.updateSettings({ model: "gpt-6.1-sol" }), () => failing.updateRun("keep", { state: "finished" }), () => failing.updatePreferences({ verdictPhrases: { approve: "x" } }),
      () => failing.upsertTracked(ID, "acme/app#1", {}), () => failing.markMigration("m-1")]) {
      try { fn(); } catch { threw += 1; }
    }
    check("failed writes throw", threw === 5);
    check("a failed write rolls back memory", failing.getSettings().model === "" && failing.getRun("keep").state === "running" &&
      failing.getPreferences().verdictPhrases.approve === DEFAULT_VERDICT_PHRASES.approve && JSON.stringify(failing.getTracked(ID)) === "{}" && !failing.hasMigration("m-1"));
    const previous = createPrReviewStore({ filePath: path.join(`${failureDirectory}-saved`, "state.json"), log: silent });
    check("a failed write leaves previous on-disk state intact", previous.getRun("keep").state === "running");
  }

  // --- legacy fixture + rollback under the previous store ------------------------
  {
    const legacyRuns = [
      ["ab000001", "acme/app#12795", "interrupted", "2026-09-30T18:00:00.000Z", "bc000005-0000-4000-8000-000000000000"],
      ["ab000002", "acme/app#12795", "finished", "2026-09-30T19:00:00.000Z", "bc000004-0000-4000-8000-000000000000"],
      ["ab000003", "acme/app#12797", "finished", "2026-09-30T20:00:00.000Z", "bc000001-0000-4000-8000-000000000000"],
      ["ab000004", "acme/app#12794", "finished", "2026-09-30T21:00:00.000Z", "bc000002-0000-4000-8000-000000000000"],
    ].map(([seed, prKey, state, createdAt, terminalId]) => ({
      id: `review_${seed}-0000-4000-8000-000000000000`, identityKey: ID, prKey, repository: "acme/app", number: Number(prKey.split("#")[1]),
      title: `PR ${prKey}`, url: `https://github.com/${prKey.replace("#", "/pull/")}`, headSha: "c".repeat(40), baseSha: "d".repeat(40), clientRequestId: "",
      preset: { provider: "codex", model: "gpt-6.1-sol", effort: "high", prompt: DEFAULT_PR_REVIEW_PROMPT }, prompt: "Please review this pr: https://github.com/x",
      terminalId, workspaceId: null, state, createdAt, startedAt: createdAt, error: null, checkoutPath: `/Users/you/src/report-viewer/.logs/pr-reviews/checkouts/review_${seed}`,
    }));
    const legacySettings = { provider: "codex", model: "gpt-6.1-sol", effort: "high", prompt: DEFAULT_PR_REVIEW_PROMPT, includeTeams: false, repositories: [{ repository: "acme/app", path: "/Users/you/src/APP" }] };
    const legacyPath = fresh("legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ version: 1, settings: legacySettings, runs: legacyRuns }));
    const store = createPrReviewStore({ filePath: legacyPath, log: silent });
    check("the legacy 4-run file loads unchanged", JSON.stringify(store.listRuns(ID).sort((a, b) => a.id.localeCompare(b.id))) === JSON.stringify([...legacyRuns].sort((a, b) => a.id.localeCompare(b.id))) &&
      JSON.stringify(store.getSettings()) === JSON.stringify(legacySettings) && !quarantined(legacyPath));
    check("legacy runs own their terminals", store.allTerminalIds().length === 4);
    // Write every new section through the new store, then load with the previous one.
    store.updatePreferences({ verdictPhrases: { approve: "ship it" } });
    store.upsertTracked(ID, "acme/app#12794", { lastRequestedAt: "2026-10-01T00:00:00Z", pull: { title: "t" } });
    store.setSkipped(ID, "acme/app#12797", "2026-10-01T00:00:00Z");
    store.saveRuns([
      { ...store.getRun(legacyRuns[0].id), supersededBy: legacyRuns[1].id },
      { ...store.getRun(legacyRuns[1].id), phase: "active", reviewedSha: "c".repeat(40), previousTerminalIds: [legacyRuns[0].terminalId], turns: [{ seq: 1, kind: "review", startedAt: legacyRuns[1].createdAt }], verdict: null, notifiedTurnSeq: 1 },
    ]);
    store.markMigration("reviews-redesign-1", "2026-10-01T00:00:00Z");
    const written = fs.readFileSync(legacyPath, "utf8");
    // A published tree is a fresh history (probe-release-tree's one commit):
    // the pinned previous store is not in it, so the rollback leg is skipped.
    let oldSource = null;
    try {
      oldSource = execFileSync("git", ["show", `${ROLLBACK_REF}:pr-review-store.js`], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      console.log(`note: ${ROLLBACK_REF} is not in this checkout's history (a published tree): the rollback leg is skipped`);
    }
    if (oldSource !== null) {
      const oldModule = path.join(root, "previous-pr-review-store.mjs");
      fs.writeFileSync(oldModule, oldSource.replace('"./atomic-json.js"', JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "atomic-json.js")).href)));
      const previous = await import(pathToFileURL(oldModule).href);
      const rollbackPath = fresh("rollback.json");
      fs.writeFileSync(rollbackPath, written);
      const old = previous.createPrReviewStore({ filePath: rollbackPath, log: silent });
      check("rollback: the previous store loads a new-format file without quarantine", !quarantined(rollbackPath));
      check("rollback: settings and every run survive", JSON.stringify(old.getSettings()) === JSON.stringify(legacySettings) && old.listRuns(ID).length === 4 &&
        old.getRun(legacyRuns[1].id).previousTerminalIds[0] === legacyRuns[0].terminalId);
      check("rollback: persisted run states are all legacy values", old.listRuns().every((r) => ["preparing", "running", "waiting", "finished", "failed", "interrupted"].includes(r.state)));
      old.updateSettings({ model: "rolled-back" });
      const rolledBack = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
      check("rollback: the previous store drops the new sections on its next write (and nothing else)", !("preferences" in rolledBack) && rolledBack.runs.length === 4);
      const forward = createPrReviewStore({ filePath: rollbackPath, log: silent });
      check("roll-forward: defaults for the dropped sections, runs and settings intact", forward.getSettings().model === "rolled-back" &&
        JSON.stringify(forward.getPreferences()) === JSON.stringify(DEFAULT_PREFERENCES) && !forward.hasMigration("reviews-redesign-1") && forward.listRuns(ID).length === 4);
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

finish("probe-pr-review-store");
