// Unit probe for atomic-json.js: the one temp+rename persistence primitive. No
// server boot — pure fs + a throwaway git repo. In probe-unit.sh, so `npm test`
// runs it.
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  writeAtomicJson,
  writeAtomicText,
  resolveWriteTarget,
  chmodPrivate,
  quarantineCorruptFile,
  createDebouncedSaver,
} from "../atomic-json.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";
import { SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function siblingsTmp(dir, base) {
  return fsSync.readdirSync(dir).filter((n) => n.startsWith(`${base}.`) && n.endsWith(".tmp"));
}

async function main() {
  const tmp = tmpDir("atomic");

  // --- write lands whole, parses, no tmp sibling left ------------------------
  const jf = path.join(tmp, "data.json");
  writeAtomicJson(jf, { a: 1, b: [2, 3] });
  const parsed = JSON.parse(fsSync.readFileSync(jf, "utf8"));
  check("json written whole and parses", parsed.a === 1 && parsed.b[1] === 3);
  check("json payload ends in a single trailing newline", fsSync.readFileSync(jf, "utf8").endsWith("}\n"));
  check("no tmp sibling after a successful write", siblingsTmp(tmp, "data.json").length === 0);

  // --- forced failure rethrows AND leaves no tmp -----------------------------
  const roDir = path.join(tmp, "ro");
  fsSync.mkdirSync(roDir);
  fsSync.chmodSync(roDir, 0o500); // owner r-x: cannot create the tmp inside
  let threw = false;
  try {
    writeAtomicJson(path.join(roDir, "x.json"), { nope: true });
  } catch {
    threw = true;
  }
  check("a failed write rethrows", threw);
  check("a failed write leaves no tmp sibling", siblingsTmp(roDir, "x.json").length === 0);
  fsSync.chmodSync(roDir, 0o700);

  // --- mode 0o600 applied to a pre-existing 0o644 target ---------------------
  const mf = path.join(tmp, "secret.json");
  fsSync.writeFileSync(mf, "{}\n", { mode: 0o644 });
  fsSync.chmodSync(mf, 0o644); // defeat umask so the precondition is real
  check("precondition: target is 0o644", (fsSync.statSync(mf).mode & 0o777) === 0o644);
  writeAtomicJson(mf, { s: 1 }, { mode: 0o600 });
  check("mode 0o600 applied to destination", (fsSync.statSync(mf).mode & 0o777) === 0o600);

  // --- 0.4: every write is private by default; an explicit mode wins ----------
  const df = path.join(tmp, "default.json");
  writeAtomicJson(df, { d: 1 });
  check("writeAtomicJson defaults a new file to 0o600", (fsSync.statSync(df).mode & 0o777) === 0o600,
    (fsSync.statSync(df).mode & 0o777).toString(8));
  fsSync.chmodSync(df, 0o644);
  writeAtomicJson(df, { d: 2 });
  check("writeAtomicJson's default tightens a pre-existing 0o644 file", (fsSync.statSync(df).mode & 0o777) === 0o600);
  const dt = path.join(tmp, "default.txt");
  writeAtomicText(dt, "t\n");
  check("writeAtomicText defaults to 0o600", (fsSync.statSync(dt).mode & 0o777) === 0o600);
  const shim = path.join(tmp, "shim.sh");
  writeAtomicText(shim, "#!/bin/sh\n", { mode: 0o755 });
  const data = path.join(tmp, "data.txt");
  writeAtomicText(data, "d\n", { mode: 0o644 });
  check("an explicit mode wins (viewer-bin's 0755 shim, 0644 data file)",
    (fsSync.statSync(shim).mode & 0o777) === 0o755 && (fsSync.statSync(data).mode & 0o777) === 0o644);

  // --- 0.4: no new hand-rolled tmp+rename writers in any server module --------
  // A state file goes through this module (temp+rename, 0600, quarantine). Each
  // allowlisted renameSync has a reason this primitive cannot serve it. The scan
  // covers source-globs.mjs's SERVER_GLOBS, so the keys are repo paths.
  const RENAME_ALLOWLIST = new Map([
    ["atomic-json.js", "the primitive itself"],
    ["ptyhost.js", "the daemon's pid file and transcript trim: their sole writer, imports only its protocol/transcript modules"],
    ["ptyhost-client.js", "daemon log rotation"],
    ["src/server/core/log-rotate.js", "the service log's copy put in place as <log>.1 (4.11): a raw log, never JSON, in the step that truncates it"],
    ["agent-activity.js", "signal-spool promotion (a move, not a write)"],
    ["cursor-hooks.js", "the user's own ~/.cursor/hooks.json"],
    ["terminal-host.js", "the ptyhost socket alias's symlink swap (a link, not a file write)"],
    ["transcript-lib.js", "retention's at-rest transcript trim (5.14): a raw transcript, never JSON; its daemon is gone"],
    ["plugins/requests/server/run-log.js", "a run log's rotation to <run>.log.1 (5.15): a move of a raw log, never JSON; its one writer (4.12 moved it out of requests.js)"],
  ]);
  const renamers = listFiles(SERVER_GLOBS, { cwd: ROOT_DIR })
    .filter((name) => /\brenameSync\b/.test(fsSync.readFileSync(path.join(ROOT_DIR, name), "utf8")));
  const unlisted = renamers.filter((name) => !RENAME_ALLOWLIST.has(name));
  check(
    "renameSync appears only in allowlisted server modules (use writeAtomicJson/Text)",
    unlisted.length === 0,
    unlisted.length ? `unlisted: ${unlisted.join(", ")}` : renamers.join(", "),
  );
  check("the renameSync scan sees the primitive itself (not vacuous)", renamers.includes("atomic-json.js"));

  // --- chmodPrivate semantics ------------------------------------------------
  check("chmodPrivate ENOENT -> false", chmodPrivate(path.join(tmp, "nope.json")) === false);
  const noxDir = path.join(tmp, "nox");
  fsSync.mkdirSync(noxDir);
  const noxFile = path.join(noxDir, "f");
  fsSync.writeFileSync(noxFile, "x");
  fsSync.chmodSync(noxDir, 0o000); // no search -> chmod of the child errors (non-ENOENT)
  let warns = 0;
  const log = { warn: () => (warns += 1) };
  const nonStrict = chmodPrivate(noxFile, { strict: false, log });
  check("chmodPrivate non-ENOENT non-strict -> false + one warn", nonStrict === false && warns === 1);
  let strictThrew = false;
  try {
    chmodPrivate(noxFile, { strict: true, log });
  } catch {
    strictThrew = true;
  }
  check("chmodPrivate non-ENOENT strict -> throws", strictThrew);
  fsSync.chmodSync(noxDir, 0o700);

  // --- resolveWriteTarget + writeAtomicText follow a symlink -----------------
  const realTxt = path.join(tmp, "real.txt");
  fsSync.writeFileSync(realTxt, "old\n");
  const linkTxt = path.join(tmp, "link.txt");
  fsSync.symlinkSync(realTxt, linkTxt);
  check("resolveWriteTarget follows a symlink to the real path", resolveWriteTarget(linkTxt) === fsSync.realpathSync(realTxt));
  writeAtomicText(linkTxt, "new\n");
  check("writeAtomicText updated the symlink TARGET", fsSync.readFileSync(realTxt, "utf8") === "new\n");
  check("the symlink itself survives the write", fsSync.lstatSync(linkTxt).isSymbolicLink());

  // --- quarantineCorruptFile -------------------------------------------------
  const corrupt = path.join(tmp, "torn.json");
  fsSync.writeFileSync(corrupt, "{ not json");
  const quarantined = quarantineCorruptFile(corrupt);
  check("quarantine moved the file aside", !fsSync.existsSync(corrupt));
  check("quarantine sibling <file>.corrupt-<ts> exists", fsSync.readdirSync(tmp).some((n) => n.startsWith("torn.json.corrupt-")));
  check("quarantine returns the quarantined path (the real sibling, its bytes intact)",
    typeof quarantined === "string" && path.dirname(quarantined) === tmp &&
      /^torn\.json\.corrupt-\d+$/.test(path.basename(quarantined)) &&
      fsSync.readFileSync(quarantined, "utf8") === "{ not json", String(quarantined));
  let qThrew = false;
  let missing;
  try {
    missing = quarantineCorruptFile(path.join(tmp, "never.json")); // ENOENT swallowed
  } catch {
    qThrew = true;
  }
  check("quarantine of a missing file is a silent no-op", !qThrew);
  check("... and returns null (nothing was moved)", missing === null, String(missing));

  // --- git cleanliness: the tmp sibling of .env.local is ignored -------------
  // A crash between write and rename must not dirty a tracked checkout. Reproduce
  // with the real .gitignore (which gained `.env.*.tmp` in this increment).
  const repo = path.join(tmp, "repo");
  fsSync.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  fsSync.copyFileSync(path.join(ROOT_DIR, ".gitignore"), path.join(repo, ".gitignore"));
  execFileSync("git", ["-C", repo, "add", ".gitignore"]);
  execFileSync("git", [
    "-C", repo,
    "-c", "user.email=probe@example.com",
    "-c", "user.name=probe",
    "commit", "-q", "-m", "init",
  ]);
  fsSync.writeFileSync(path.join(repo, ".env.local"), "X=1\n"); // ignored
  // Simulate crash residue: a leftover tmp sibling with a real pid-shaped name.
  const tmpName = `.env.local.${process.pid}.tmp`;
  fsSync.writeFileSync(path.join(repo, tmpName), "X=2\n");
  let ignored = false;
  try {
    execFileSync("git", ["-C", repo, "check-ignore", "-q", tmpName]);
    ignored = true;
  } catch {
    ignored = false;
  }
  check("git check-ignore matches the .env.local tmp sibling", ignored);
  const porcelain = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" });
  check("git status is clean despite the tmp residue", porcelain.trim() === "", JSON.stringify(porcelain));

  // Also prove writeAtomicText through a symlink into the repo leaves it clean.
  const wt = path.join(tmp, "wt");
  fsSync.mkdirSync(wt);
  fsSync.symlinkSync(path.join(repo, ".env.local"), path.join(wt, ".env.local"));
  fsSync.rmSync(path.join(repo, tmpName), { force: true });
  writeAtomicText(path.join(wt, ".env.local"), "X=3\n");
  check("symlinked .env.local write updated the repo file", fsSync.readFileSync(path.join(repo, ".env.local"), "utf8") === "X=3\n");
  const porcelain2 = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" });
  check("repo still clean after a through-symlink write", porcelain2.trim() === "", JSON.stringify(porcelain2));

  // --- createDebouncedSaver --------------------------------------------------
  let calls = 0;
  let ok = true;
  const saver = createDebouncedSaver({ save: () => (calls++, ok), debounceMs: 20, label: "probe" });
  saver.saveSoon();
  saver.saveSoon();
  saver.saveSoon();
  await sleep(70);
  check("saveSoon coalesces to one save per window", calls === 1, `calls=${calls}`);

  calls = 0;
  ok = false;
  saver.saveSoon();
  await sleep(80); // several fires, each fails and re-arms
  const failedFires = calls;
  check("a failing save re-arms", failedFires >= 1, `fires=${failedFires}`);
  ok = true;
  await sleep(40);
  check("re-arm stops once save succeeds", saver.pending === false);

  calls = 0;
  ok = true;
  const fr = saver.flush();
  check("flush saves synchronously and returns ok", fr.ok === true && calls === 1);
  check("no timer pending after a successful flush", saver.pending === false);

  calls = 0;
  ok = false;
  const fr2 = saver.flush();
  check("flush returns { ok:false } on failure and re-arms", fr2.ok === false && saver.pending === true);
  saver.cancel();
  check("cancel clears the pending timer", saver.pending === false);

  fsSync.rmSync(tmp, { recursive: true, force: true });
  finish("atomic-json");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
