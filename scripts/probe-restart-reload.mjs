// Unit probe for the Restart button's reload decision (restart-speed Tier 1,
// item 7a). No server boot; in probe-unit.sh. The live restart route only runs
// on :3777, so the pieces are pinned here and by probe-restart-button-browser:
//   - shouldReloadAfterRestart (public/js/core/restart-reload.js): reload unless
//     every /api/config field but bootId and build matches the page's load-time copy, and
//     always when either side lacks an assetVersion.
//   - waitForNewBoot: an answer from the dying boot (or a refusal, a 503, a
//     missing/foreign-typed bootId) never ends the wait; one request in flight;
//     the 30s "slow" callback fires once, polling continues; cancel and give-up
//     (which says whether the old boot was still answering).
//   - restartWaitOutcome: a give-up is reported (never silent); a reload due
//     after the slow mark is offered, not forced.
//   - pinPageConfig: first pin wins, frozen copy.
//   - computeAssetVersion (asset-fingerprint.js): deterministic; changes with a
//     public/ or shared/ file's size, mtime, addition, and a vendored package's
//     version; ignores the rest of node_modules and dotfiles; fail-open (a
//     unique value) on an unreadable entry; never throws.
//   - FE_VENDOR_MOUNTS is the only source of /vendor mounts, and covers every
//     /vendor/<x>/ the page references; every vendor file the page (or a
//     plugin's client) loads is in its row's `files`, which exist (4.34).
//   - terminalScrollback (5.20a): not per-boot, so a changed value reloads and
//     an unchanged one keeps the page; server.js serves its schema row; each of
//     the three browser xterm sites (terminals.js, the Requests peek, the
//     Reviews terminal) reads it with `?? 50000` from fingerprinted code, so an
//     older server's page (no field) meets a 5.20a boot only with a changed
//     assetVersion. The served value reaching each xterm: the browser probes
//     (probe-terminal-output-browser, probe-restart-button-browser,
//     probe-reviews-page-browser).
//   - 5.9: autoReload is not per-boot (a change reloads); the Restart button's
//     pending flag (setButtonRestartPending / buttonRestartPending: nesting,
//     the boot a flow ended on, requests.js bracketing restartServer); the
//     probe-only asset salt (computeAssetVersion `salt`, and server.js mixing
//     it in only on a probe instance off the default state dir); server.js
//     serving autoReload from the fe.autoReload row. The banner itself:
//     probe-update-banner-browser.
//   - 5.8: build ({version, sha, dirty}) is per-boot, reload-neutral beside
//     bootId: a build-only difference (a server-only commit, a dirty flag, a
//     version bump without FE change, the field appearing or going) keeps the
//     page; a build difference beside a changed assetVersion still reloads.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buttonRestartPending,
  pinPageConfig,
  pinnedPageConfig,
  restartWaitOutcome,
  setButtonRestartPending,
  shouldReloadAfterRestart,
  waitForNewBoot,
} from "../public/js/core/restart-reload.js";
import { FE_VENDOR_MOUNTS, computeAssetVersion } from "../asset-fingerprint.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BASE = {
  homeDir: "/Users/x",
  defaultDir: "/Users/x/project",
  githubLoginSuffix: "",
  tasks: true,
  whatsapp: false,
  wechat: false,
  webglTerminals: false,
  assetVersion: "a0123456789abcdef01234567",
  bootId: "boot-old",
  features: { requests: true, prReviews: true, whatsapp: false, codexEffort: "ultra", workspacesRoot: "/Users/x/ws" },
  terminalScrollback: 50000,
};

function decisionChecks() {
  check("same code, new boot: keep the page", shouldReloadAfterRestart(BASE, { ...BASE, bootId: "boot-new" }) === false);
  check(
    "key order does not matter",
    shouldReloadAfterRestart(BASE, Object.fromEntries(Object.entries({ ...BASE, bootId: "n" }).reverse())) === false,
  );
  check("browser code changed (assetVersion): reload", shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", assetVersion: "a-other" }) === true);
  for (const flag of ["tasks", "whatsapp", "wechat", "webglTerminals"]) {
    check(`FE flag ${flag} flipped: reload`, shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", [flag]: !BASE[flag] }) === true);
  }
  check(
    "an unchanged features object (any key order) keeps the page",
    shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", features: Object.fromEntries(Object.entries(BASE.features).reverse()) }) === false,
  );
  check(
    "a flag inside features flipped: reload",
    shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", features: { ...BASE.features, prReviews: false } }) === true,
  );
  check(
    "a page from before features existed: reload once",
    shouldReloadAfterRestart(Object.fromEntries(Object.entries(BASE).filter(([key]) => key !== "features")), { ...BASE, bootId: "n" }) === true,
  );
  check("defaultDir changed: reload", shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", defaultDir: "/elsewhere" }) === true);
  check("githubLoginSuffix changed: reload",
    shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", githubLoginSuffix: "-acme" }) === true);
  const { defaultDir: _d, githubLoginSuffix: _g, ...beforeDefaultDir } = BASE;
  check("a page from before 1.6's defaultDir/githubLoginSuffix: reload once",
    shouldReloadAfterRestart(beforeDefaultDir, { ...BASE, bootId: "n" }) === true);
  check("a field the page never saw: reload", shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", newFlag: false }) === true);
  const { tasks: _dropped, ...withoutTasks } = BASE;
  check("a field the new server dropped: reload", shouldReloadAfterRestart(BASE, { ...withoutTasks, bootId: "n" }) === true);
  const { assetVersion: _a, ...noAsset } = BASE;
  check("page loaded from a server without assetVersion: reload", shouldReloadAfterRestart(noAsset, { ...BASE, bootId: "n" }) === true);
  check("new server without assetVersion: reload", shouldReloadAfterRestart(BASE, { ...noAsset, bootId: "n" }) === true);
  check("empty assetVersion on both: reload", shouldReloadAfterRestart({ ...BASE, assetVersion: "" }, { ...BASE, assetVersion: "", bootId: "n" }) === true);
  check("no page config (boot fetch failed): reload", shouldReloadAfterRestart(null, BASE) === true && shouldReloadAfterRestart(undefined, BASE) === true);
  check("no new config: reload", shouldReloadAfterRestart(BASE, null) === true && shouldReloadAfterRestart(BASE, []) === true);
  // 5.20a: the browser scrollback is read when a view is built, so it is an
  // FE-visible field, never a per-boot one.
  check("terminalScrollback unchanged across a boot: keep the page",
    shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", terminalScrollback: 50000 }) === false);
  check("terminalScrollback changed (50000 -> 20000): reload",
    shouldReloadAfterRestart(BASE, { ...BASE, bootId: "n", terminalScrollback: 20000 }) === true &&
      shouldReloadAfterRestart({ ...BASE, terminalScrollback: 20000 }, { ...BASE, bootId: "n" }) === true);
  const { terminalScrollback: _s, ...beforeScrollback } = BASE;
  // A page from before 5.20a and its first 5.20a boot: the generic rule reloads
  // (absent != 50000, the safe direction). It is never a needless reload: that
  // boot's tree changed public/js/terminals.js, so its assetVersion differs too
  // (the source checks below pin that the readers are fingerprinted files).
  check("a page from before 5.20a's terminalScrollback, a 5.20a boot: reload (its assetVersion moved too)",
    shouldReloadAfterRestart(beforeScrollback, { ...BASE, bootId: "n", assetVersion: "a-5.20a" }) === true &&
      shouldReloadAfterRestart(beforeScrollback, { ...BASE, bootId: "n" }) === true);
  check("a rollback to a server without terminalScrollback: reload",
    shouldReloadAfterRestart(BASE, { ...beforeScrollback, bootId: "n" }) === true);
  // 5.9: autoReload joins the reload decision (SCRIPTORIUM_FE_AUTO_RELOAD
  // changed between boots reloads a Restart-clicking page), never per-boot.
  check("autoReload unchanged across a boot: keep the page",
    shouldReloadAfterRestart({ ...BASE, autoReload: false }, { ...BASE, bootId: "n", autoReload: false }) === false);
  check("autoReload changed (false -> true): reload",
    shouldReloadAfterRestart({ ...BASE, autoReload: false }, { ...BASE, bootId: "n", autoReload: true }) === true);
  check(
    "nested values compare structurally",
    shouldReloadAfterRestart({ ...BASE, extra: { a: 1, b: [1, 2] } }, { ...BASE, bootId: "n", extra: { b: [1, 2], a: 1 } }) === false &&
      shouldReloadAfterRestart({ ...BASE, extra: { a: 1 } }, { ...BASE, bootId: "n", extra: { a: 2 } }) === true,
  );
}

function outcomeChecks() {
  const same = { ...BASE, bootId: "boot-new" };
  const changed = { ...BASE, bootId: "boot-new", assetVersion: "a-other" };
  check("outcome: a newer click took over", restartWaitOutcome({ cancelled: true }, { pageConfig: BASE }) === "cancelled");
  check(
    "outcome: a give-up is reported, never dropped silently",
    restartWaitOutcome({ timedOut: true, oldServerAnswering: false }, { pageConfig: BASE, slowFired: true }) === "gave-up",
  );
  check("outcome: same code keeps the page", restartWaitOutcome({ config: same }, { pageConfig: BASE }) === "stay");
  check(
    "outcome: same code after the slow mark still keeps the page",
    restartWaitOutcome({ config: same }, { pageConfig: BASE, slowFired: true }) === "stay",
  );
  check("outcome: changed code within the wait reloads", restartWaitOutcome({ config: changed }, { pageConfig: BASE }) === "reload");
  check(
    "outcome: changed code after the slow mark is offered, not forced",
    restartWaitOutcome({ config: changed }, { pageConfig: BASE, slowFired: true }) === "offer-reload",
  );
}

function pinChecks() {
  check("nothing pinned before boot", pinnedPageConfig() === null);
  pinPageConfig(null);
  check("a null config does not pin", pinnedPageConfig() === null);
  const config = { ...BASE };
  pinPageConfig(config);
  config.assetVersion = "mutated-after-pin";
  pinPageConfig({ ...BASE, bootId: "a-later-boot" });
  const pinned = pinnedPageConfig();
  check(
    "first pin wins; it is a frozen copy",
    pinned?.assetVersion === BASE.assetVersion && pinned.bootId === "boot-old" && Object.isFrozen(pinned),
    JSON.stringify(pinned),
  );
}

// A virtual clock: sleep advances it, so 30s of polling runs instantly.
function harness(answers, { advancePerFetchMs = 0 } = {}) {
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let fetches = 0;
  const sleeps = [];
  return {
    get fetches() {
      return fetches;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    sleeps,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    fetchConfig: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetches += 1;
      await Promise.resolve();
      clock += advancePerFetchMs;
      inFlight -= 1;
      const answer = typeof answers === "function" ? answers(fetches, clock) : answers[Math.min(fetches, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

async function waitChecks() {
  {
    const h = harness([
      { bootId: "boot-old" },
      { bootId: "boot-old" },
      new Error("connection refused"),
      null, // a 503 from the draining server, or a non-JSON body
      { assetVersion: "x" }, // no bootId (a server from before it)
      { bootId: 42 },
      { bootId: "" },
      { ...BASE, bootId: "boot-new" },
    ]);
    const result = await waitForNewBoot({ baselineBootId: "boot-old", ...h });
    check(
      "old boot, refusals, 503s and missing ids never end the wait; the new boot does",
      result.config?.bootId === "boot-new" && h.fetches === 8,
      JSON.stringify({ result, fetches: h.fetches }),
    );
    check("polls are sequential: one request in flight", h.maxInFlight === 1);
    check("polls every 250ms before the slow mark", h.sleeps.length === 7 && h.sleeps.every((ms) => ms === 250), JSON.stringify(h.sleeps));
  }
  {
    // The old server keeps answering for 40s (the restart never happened), then
    // a new boot appears: slow fires once at >=30s with oldServerAnswering.
    const slowCalls = [];
    const h = harness((_n, clock) => (clock >= 40000 ? { bootId: "boot-new" } : { bootId: "boot-old" }));
    const result = await waitForNewBoot({
      baselineBootId: "boot-old",
      ...h,
      onSlow: (info) => slowCalls.push({ ...info, at: h.now() }),
    });
    check(
      "slow fires exactly once, at or after 30s, and polling continues to the new boot",
      result.config?.bootId === "boot-new" && slowCalls.length === 1 && slowCalls[0].at >= 30000 && slowCalls[0].at < 30250 + 2000,
      JSON.stringify({ slowCalls, result }),
    );
    check("slow reports the old server still answering", slowCalls[0]?.oldServerAnswering === true);
    check(
      "after the slow mark polling slows to 2s",
      h.sleeps.filter((ms) => ms === 2000).length >= 4 && h.sleeps.indexOf(2000) > 100,
      JSON.stringify({ first2000: h.sleeps.indexOf(2000), n: h.sleeps.length }),
    );
  }
  {
    const slowCalls = [];
    const h = harness(() => new Error("refused"));
    const result = await waitForNewBoot({
      baselineBootId: "boot-old",
      ...h,
      giveUpAfterMs: 60000,
      onSlow: (info) => {
        slowCalls.push(info);
        throw new Error("a throwing UI callback must not end the wait");
      },
    });
    check(
      "a server that never answers: slow says so (not the old server), then the wait gives up",
      result.timedOut === true && result.oldServerAnswering === false && slowCalls.length === 1 && slowCalls[0].oldServerAnswering === false,
      JSON.stringify({ result, slowCalls }),
    );
  }
  {
    const h = harness(() => ({ bootId: "boot-old" }));
    const result = await waitForNewBoot({ baselineBootId: "boot-old", ...h, giveUpAfterMs: 60000 });
    check(
      "the old boot answering to the end: the give-up says it never restarted",
      result.timedOut === true && result.oldServerAnswering === true,
      JSON.stringify(result),
    );
  }
  {
    let cancelled = false;
    const h = harness((n) => {
      if (n === 3) cancelled = true;
      return { bootId: "boot-old" };
    });
    const result = await waitForNewBoot({ baselineBootId: "boot-old", ...h, isCancelled: () => cancelled });
    check("cancel (a newer restart) ends the wait with no further polls", result.cancelled === true && h.fetches === 3, JSON.stringify({ result, fetches: h.fetches }));
  }
  {
    const h = harness([{ bootId: "boot-new" }]);
    let resolvedLate = false;
    const result = await waitForNewBoot({
      baselineBootId: "boot-old",
      ...h,
      isCancelled: () => resolvedLate,
      fetchConfig: async (timeoutMs) => {
        check("each poll carries the per-request timeout", timeoutMs === 3000, String(timeoutMs));
        resolvedLate = true; // cancelled while this request was in flight
        return { bootId: "boot-new" };
      },
    });
    check("a cancel during an in-flight poll wins over its answer", result.cancelled === true);
  }
  {
    const h = harness([{ bootId: "any-boot" }]);
    const result = await waitForNewBoot({ baselineBootId: null, ...h });
    check("no baseline: the first boot that answers with an id ends the wait", result.config?.bootId === "any-boot" && h.fetches === 1);
  }
}

function writeFile(file, text, mtimeSec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  if (mtimeSec) fs.utimesSync(file, mtimeSec, mtimeSec);
}

function fingerprintChecks() {
  const tmp = tmpDir("asset-fp");
  try {
    const t0 = 1700000000;
    writeFile(path.join(tmp, "public/index.html"), "<html></html>", t0);
    writeFile(path.join(tmp, "public/js/app.js"), "export {};", t0);
    writeFile(path.join(tmp, "shared/model.js"), "export const x = 1;", t0);
    for (const { pkg } of FE_VENDOR_MOUNTS) {
      writeFile(path.join(tmp, "node_modules", pkg, "package.json"), JSON.stringify({ name: pkg, version: "1.0.0" }));
    }
    const v1 = computeAssetVersion({ rootDir: tmp });
    check("deterministic, and marked stable", v1 === computeAssetVersion({ rootDir: tmp }) && v1.startsWith("a"), v1);

    writeFile(path.join(tmp, "public/.DS_Store"), "finder", t0 + 50);
    writeFile(path.join(tmp, "node_modules/emoji-datasource/img/x.png"), "png", t0 + 50);
    writeFile(path.join(tmp, "node_modules/@xterm/xterm/lib/xterm.js"), "changed", t0 + 50);
    check(
      "dotfiles and package contents (not their version) leave it unchanged",
      computeAssetVersion({ rootDir: tmp }) === v1,
    );

    fs.utimesSync(path.join(tmp, "public/js/app.js"), t0 + 10, t0 + 10);
    const vMtime = computeAssetVersion({ rootDir: tmp });
    check("a public/ file's mtime changes it", vMtime !== v1);
    fs.utimesSync(path.join(tmp, "public/js/app.js"), t0, t0);
    check("restoring the mtime restores it (stat-based)", computeAssetVersion({ rootDir: tmp }) === v1);

    writeFile(path.join(tmp, "public/js/app.js"), "export { };", t0);
    const vSize = computeAssetVersion({ rootDir: tmp });
    check("a public/ file's size changes it", vSize !== v1);
    writeFile(path.join(tmp, "public/js/app.js"), "export {};", t0);

    writeFile(path.join(tmp, "shared/new.js"), "export {};", t0);
    check("a new shared/ file changes it", computeAssetVersion({ rootDir: tmp }) !== v1);
    fs.rmSync(path.join(tmp, "shared/new.js"));
    check("removing it restores it", computeAssetVersion({ rootDir: tmp }) === v1);

    for (const { pkg } of FE_VENDOR_MOUNTS) {
      const manifest = path.join(tmp, "node_modules", pkg, "package.json");
      writeFile(manifest, JSON.stringify({ name: pkg, version: "1.0.1" }));
      const bumped = computeAssetVersion({ rootDir: tmp });
      writeFile(manifest, JSON.stringify({ name: pkg, version: "1.0.0" }));
      check(`a ${pkg} version bump changes it`, bumped !== v1 && computeAssetVersion({ rootDir: tmp }) === v1);
    }

    // Plugins (3.4): no plugins/ at all is stable (checked above); one with
    // only index.js, a plugin with no client/ or styles.css, and its
    // server/** and probes/** leave the value alone.
    writeFile(path.join(tmp, "plugins/index.js"), "export const PLUGINS = [];", t0);
    check("plugins/index.js alone leaves it unchanged (and stable)", computeAssetVersion({ rootDir: tmp }) === v1);
    writeFile(path.join(tmp, "plugins/acme-chip/server/index.js"), "export function register() {}", t0);
    writeFile(path.join(tmp, "plugins/acme-chip/probes/probe-acme-chip.mjs"), "// probe", t0);
    const vNoClient = computeAssetVersion({ rootDir: tmp });
    check("a plugin with no client/, styles.css or manifest.js: unchanged and stable", vNoClient === v1 && vNoClient.startsWith("a"), vNoClient);
    writeFile(path.join(tmp, "plugins/acme-chip/manifest.js"), "export default {};", t0);
    const vManifest = computeAssetVersion({ rootDir: tmp });
    check("a plugin's manifest.js changes it", vManifest !== v1 && vManifest.startsWith("a"), vManifest);
    writeFile(path.join(tmp, "plugins/acme-chip/client/index.js"), "export function activate() {}", t0);
    const vClient = computeAssetVersion({ rootDir: tmp });
    check("a plugin's client file changes it", vClient !== vManifest && vClient.startsWith("a"));
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/client/index.js"), t0 + 10, t0 + 10);
    check("a client file's mtime changes it", computeAssetVersion({ rootDir: tmp }) !== vClient);
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/client/index.js"), t0, t0);
    // A nested client file (4.28b: a moved legacy tree, client/legacy/**).
    const nested = path.join(tmp, "plugins/acme-chip/client/legacy/widgets/x.js");
    writeFile(nested, "export const x = 1;", t0);
    const vNested = computeAssetVersion({ rootDir: tmp });
    check("a nested client file (client/legacy/**) changes it", vNested !== vClient && vNested.startsWith("a"));
    fs.utimesSync(nested, t0 + 10, t0 + 10);
    check("a nested client file's mtime changes it", computeAssetVersion({ rootDir: tmp }) !== vNested);
    fs.rmSync(path.join(tmp, "plugins/acme-chip/client/legacy"), { recursive: true });
    check("removing the nested client file restores it", computeAssetVersion({ rootDir: tmp }) === vClient);
    writeFile(path.join(tmp, "plugins/acme-chip/styles.css"), ".acme {}", t0);
    const vStyles = computeAssetVersion({ rootDir: tmp });
    check("a plugin's styles.css changes it", vStyles !== vClient && vStyles.startsWith("a"));
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/styles.css"), t0 + 10, t0 + 10);
    check("its mtime too", computeAssetVersion({ rootDir: tmp }) !== vStyles);
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/styles.css"), t0, t0);
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/manifest.js"), t0 + 10, t0 + 10);
    check("a manifest.js mtime changes it", computeAssetVersion({ rootDir: tmp }) !== vStyles);
    fs.utimesSync(path.join(tmp, "plugins/acme-chip/manifest.js"), t0, t0);
    writeFile(path.join(tmp, "plugins/acme-chip/server/index.js"), "export function register() { /* changed */ }", t0 + 20);
    writeFile(path.join(tmp, "plugins/index.js"), "export const PLUGINS = [ ];", t0 + 20);
    writeFile(path.join(tmp, "plugins/.acme-hidden/client/x.js"), "export {};", t0);
    check("plugins/index.js, server/** and a dot dir leave it unchanged", computeAssetVersion({ rootDir: tmp }) === vStyles);
    fs.rmSync(path.join(tmp, "plugins"), { recursive: true });
    check("removing plugins/ restores the plain value", computeAssetVersion({ rootDir: tmp }) === v1);

    fs.rmSync(path.join(tmp, "node_modules/marked/package.json"));
    const u1 = computeAssetVersion({ rootDir: tmp });
    const u2 = computeAssetVersion({ rootDir: tmp });
    check("fail-open: an unreadable vendor manifest gives a unique 'u' value", u1.startsWith("u") && u2.startsWith("u") && u1 !== u2 && u1 !== v1, `${u1} ${u2}`);
    writeFile(path.join(tmp, "node_modules/marked/package.json"), JSON.stringify({ name: "marked" }));
    check("fail-open: a manifest without a version too", computeAssetVersion({ rootDir: tmp }).startsWith("u"));
    writeFile(path.join(tmp, "node_modules/marked/package.json"), JSON.stringify({ name: "marked", version: "1.0.0" }));
    fs.rmSync(path.join(tmp, "shared"), { recursive: true });
    check("fail-open: a missing asset dir", computeAssetVersion({ rootDir: tmp }).startsWith("u"));
    let threw = null;
    let bad;
    try {
      bad = computeAssetVersion({ rootDir: undefined });
    } catch (error) {
      threw = error;
    }
    check("never throws (even without a rootDir)", threw === null && bad.startsWith("u"), String(threw));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const real = computeAssetVersion({ rootDir: ROOT });
  check("the real checkout fingerprints stably", real.startsWith("a") && real === computeAssetVersion({ rootDir: ROOT }), real);
}

// 4.15: the mount loop and the table are found by symbol across the server
// source (SERVER_GLOBS, which holds plugins/*/server/**), not by file name, so
// a move (4.16a2's main.js, 4.18d's static.js) keeps these checks pointed at
// them.
const MOUNT_LOOP = /for \(const \{ mount, pkg, subdir, files \} of FE_VENDOR_MOUNTS\)/;
const VENDOR_LITERAL = /["'`]\/vendor\//;

function mountSourceChecks() {
  const files = [...new Set([...listFiles(SERVER_GLOBS), ...listFiles(["plugins/*/server/**/*.js"])])];
  const text = new Map(files.map((file) => [file, fs.readFileSync(path.join(ROOT, file), "utf8")]));
  const loops = files.filter((file) => MOUNT_LOOP.test(text.get(file)));
  check("exactly one server file holds the FE_VENDOR_MOUNTS mount loop", loops.length === 1, `found in: ${loops.join(", ") || "none"}`);
  check(
    "the mount loop's file mounts /vendor only through FE_VENDOR_MOUNTS",
    loops.length === 1 && !VENDOR_LITERAL.test(text.get(loops[0])),
    loops.join(", "),
  );
  const owners = files.filter((file) => /export const FE_VENDOR_MOUNTS\b/.test(text.get(file)));
  check("exactly one server file exports FE_VENDOR_MOUNTS", owners.length === 1, `found in: ${owners.join(", ") || "none"}`);
  const stray = files.filter((file) => !owners.includes(file) && VENDOR_LITERAL.test(text.get(file)));
  check("no server file but FE_VENDOR_MOUNTS's own names a /vendor/ path", stray.length === 0,
    stray.length ? `found in: ${stray.join(", ")}` : `${files.length} files scanned`);
}

function mountChecks() {
  mountSourceChecks();
  const mounts = new Set(FE_VENDOR_MOUNTS.map((m) => m.mount));
  const referenced = new Set();
  const referencedFiles = new Set();
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.(html|js|css)$/.test(name)) {
        const text = fs.readFileSync(p, "utf8");
        for (const m of text.matchAll(/["'(]\/vendor\/([a-z0-9-]+)\//g)) referenced.add(`/vendor/${m[1]}`);
        for (const m of text.matchAll(/["'(](\/vendor\/[a-z0-9-]+\/[A-Za-z0-9_./-]+)["')?#]/g)) referencedFiles.add(m[1]);
      }
    }
  };
  walk(path.join(ROOT, "public"));
  if (fs.existsSync(path.join(ROOT, "plugins"))) {
    for (const id of fs.readdirSync(path.join(ROOT, "plugins"))) {
      const client = path.join(ROOT, "plugins", id, "client");
      if (fs.existsSync(client)) walk(client);
    }
  }
  const missing = [...referenced].filter((mount) => !mounts.has(mount));
  check("every /vendor/<x>/ the page references is a fingerprinted mount", referenced.size > 0 && missing.length === 0, missing.join(", "));
  // 4.34: a mount serves only its row's files, so every file the page loads is listed.
  const listed = new Set(FE_VENDOR_MOUNTS.flatMap(({ mount, files }) => (files ?? []).map((file) => `${mount}/${file}`)));
  const unlisted = [...referencedFiles].filter((url) => !listed.has(url));
  check(`every /vendor file the page loads is in its row's files (${referencedFiles.size})`,
    referencedFiles.size >= 7 && unlisted.length === 0, unlisted.join(", "));
  for (const { pkg, subdir, files } of FE_VENDOR_MOUNTS) {
    check(`vendor mount ${pkg}${subdir ? `/${subdir}` : ""} exists`, fs.existsSync(path.join(ROOT, "node_modules", pkg, subdir)));
    const absent = (files ?? []).filter((file) => !fs.existsSync(path.join(ROOT, "node_modules", pkg, subdir, file)));
    check(`vendor mount ${pkg}: its files exist (${(files ?? []).length})`, files?.length > 0 && absent.length === 0, absent.join(", "));
  }
}

// 5.20a: where terminalScrollback comes from and where the FE reads it. The
// three sites read the field through workspaceSlice (the config each file
// already uses), each exactly once, with the 50000 fallback for an older
// server, and keep no literal depth. All three are fingerprinted files (a
// public/ file, a plugin's client/ and client/legacy/ file: fingerprintChecks),
// so the field's arrival rides an assetVersion change.
const SCROLLBACK_READ = "scrollback: workspaceSlice.get().config?.terminalScrollback ?? 50000,";
const SCROLLBACK_SITES = [
  "public/js/terminals.js",
  "plugins/requests/client/requests.js",
  "plugins/pr-reviews/client/legacy/pr-review-terminal.js",
];

function scrollbackSourceChecks() {
  for (const file of SCROLLBACK_SITES) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    const reads = text.split(SCROLLBACK_READ).length - 1;
    const literals = [...text.matchAll(/\bscrollback:\s*\d/g)].length;
    check(`${file}: its xterm reads /api/config terminalScrollback ?? 50000 (once, no literal depth)`,
      reads === 1 && literals === 0 && /\bworkspaceSlice\b/.test(text.split("\n").filter((line) => /^import /.test(line)).join("\n")),
      `reads ${reads}, literal depths ${literals}`);
  }
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const route = server.slice(server.indexOf('app.get("/api/config"'));
  check("server.js serves terminalScrollback from the terminal.browserScrollback row",
    /\bconst BROWSER_SCROLLBACK = readRow\("terminal\.browserScrollback"\);/.test(server) &&
      /^\s*terminalScrollback: BROWSER_SCROLLBACK,$/m.test(route.slice(0, route.indexOf("\n});"))));
}

// 5.9: the Restart button's own flow, so the stale-FE banner never doubles it.
function pendingChecks() {
  check("pending: idle at load, and for any boot id", buttonRestartPending() === false && buttonRestartPending("boot-x") === false);
  setButtonRestartPending(true);
  check("pending: true while a flow runs, whatever boot is asked", buttonRestartPending() === true && buttonRestartPending("boot-x") === true);
  setButtonRestartPending(true);
  setButtonRestartPending(false);
  check("pending: calls nest (a second click's flow ending leaves the first pending)", buttonRestartPending() === true);
  setButtonRestartPending(false, { bootId: "boot-ended" });
  check("pending: false once every flow ended", buttonRestartPending() === false && buttonRestartPending("boot-x") === false);
  check("pending: the boot a flow ended on stays the button's", buttonRestartPending("boot-ended") === true);
  setButtonRestartPending(false);
  check("pending: an extra false never goes below idle", buttonRestartPending() === false);
  setButtonRestartPending(true);
  check("pending: a later flow is pending again", buttonRestartPending() === true);
  setButtonRestartPending(false);
  for (let i = 0; i < 9; i += 1) setButtonRestartPending(false, { bootId: `boot-${i}` });
  check("pending: the remembered boots are bounded (the oldest forgotten)",
    buttonRestartPending("boot-ended") === false && buttonRestartPending("boot-8") === true);
  // requests.js brackets restartServer: true first, false (with the boot the
  // flow ended on) in a finally, around the whole flow.
  const requests = fs.readFileSync(path.join(ROOT, "plugins/requests/client/requests.js"), "utf8");
  const start = requests.indexOf("export async function restartServer() {");
  const body = requests.slice(start, requests.indexOf("\n}\n", start));
  check("requests.js: restartServer brackets its flow with setButtonRestartPending (true, then false with the boot in a finally)",
    start >= 0 && /setButtonRestartPending\(true\);[\s\S]*try \{[\s\S]*await runRestartFlow\(\);[\s\S]*\} finally \{\s*setButtonRestartPending\(false, \{ bootId: endedOn \}\);/.test(body),
    body.slice(0, 400));
}

// 5.8: build is per-boot (reload-neutral), like bootId.
function buildChecks() {
  const build = { version: "0.1.0", sha: "0123456789ab", dirty: false };
  const page = { ...BASE, build };
  check("bootId-only difference: keep the page (still)", shouldReloadAfterRestart(page, { ...page, bootId: "n" }) === false);
  check("build-only difference (a server-only commit: another sha, dirty, version): keep the page",
    shouldReloadAfterRestart(page, { ...page, build: { version: "0.2.0", sha: "ba9876543210", dirty: true } }) === false &&
      shouldReloadAfterRestart(page, { ...page, bootId: "n", build: { ...build, sha: "ba9876543210" } }) === false &&
      shouldReloadAfterRestart(page, { ...page, bootId: "n", build: { ...build, dirty: null, sha: null } }) === false);
  check("build appearing (a page from before 5.8) or going (a rollback): keep the page",
    shouldReloadAfterRestart(BASE, { ...page, bootId: "n" }) === false && shouldReloadAfterRestart(page, { ...BASE, bootId: "n" }) === false);
  check("build changed beside a changed assetVersion: reload (the FE moved)",
    shouldReloadAfterRestart(page, { ...page, bootId: "n", assetVersion: "a-other", build: { ...build, sha: "ba9876543210" } }) === true);
  check("build changed beside a flipped FE flag: reload",
    shouldReloadAfterRestart(page, { ...page, bootId: "n", tasks: !page.tasks, build: { ...build, sha: "ba9876543210" } }) === true);
  check("the restart outcome for a build-only boot: stay",
    restartWaitOutcome({ config: { ...page, bootId: "boot-new", build: { ...build, sha: "ba9876543210" } } }, { pageConfig: page }) === "stay");
}

// 5.9: the probe-only asset salt and the autoReload field's source.
function saltAndAutoReloadChecks() {
  const plain = computeAssetVersion({ rootDir: ROOT });
  const salted = computeAssetVersion({ rootDir: ROOT, salt: "probe-salt-1" });
  check("salt: an empty or absent salt leaves the fingerprint as is",
    computeAssetVersion({ rootDir: ROOT, salt: "" }) === plain);
  check("salt: a salt changes it, stably, and another salt changes it again",
    salted !== plain && salted.startsWith("a") && salted === computeAssetVersion({ rootDir: ROOT, salt: "probe-salt-1" }) &&
      computeAssetVersion({ rootDir: ROOT, salt: "probe-salt-2" }) !== salted);
  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  check("server.js reads the salt only on a probe instance off the default state dir",
    /const ASSET_SALT_PROBE = INSTANCE_MODE === "probe" && !IS_DEFAULT_STATE_DIR;/.test(server) &&
      /salt: ASSET_SALT_PROBE \? readRow\("test\.assetSalt"\) \?\? "" : "",/.test(server) &&
      server.split('readRow("test.assetSalt")').length === 2);
  const route = server.slice(server.indexOf('app.get("/api/config"'));
  check("server.js serves autoReload from the fe.autoReload row",
    /\bconst FE_AUTO_RELOAD = readRow\("fe\.autoReload"\) === true;/.test(server) &&
      /^\s*autoReload: FE_AUTO_RELOAD,$/m.test(route.slice(0, route.indexOf("\n});"))));
}

decisionChecks();
buildChecks();
pendingChecks();
saltAndAutoReloadChecks();
scrollbackSourceChecks();
outcomeChecks();
pinChecks();
await waitChecks();
fingerprintChecks();
mountChecks();
finish("probe-restart-reload");
