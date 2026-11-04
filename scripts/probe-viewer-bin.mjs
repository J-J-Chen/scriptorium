#!/usr/bin/env node
// probe-viewer-bin.mjs — PURE byte-identity pin for viewer-bin.js. Renders
// renderViewerBinFiles() against the fixed-bin-dir inputs and
// proves every generated file is byte-for-byte the pre-move golden fixture: same
// path set, same sha256 per path, same mode. Also node --check's the .cjs shim and
// (when shellcheck is present) lints each rendered .sh — skipped, not failed, when
// shellcheck is unavailable, since it's not a repo dependency.
//
// Then pins the WRITER (ensureViewerTerminalFiles) against a temp bin dir — the
// boot probes only ever hit its fresh-dir path: an unchanged second run rewrites
// nothing (same inode + mtime), a byte change / mode drift / missing file is
// rewritten through temp+rename with the exact mode, an fd open on the old inode
// keeps its old bytes, a failed write rethrows, and no `.tmp` is ever left behind.
// CURSOR_HOOKS=0 in both spellings keeps the writer's Cursor merge off ~/.cursor:
// the canonical one wins (cursor-hooks.js cursorHooksEnv, 2.12), so a shell's
// SCRIPTORIUM_CURSOR_HOOKS=1 would otherwise beat a legacy-only "0".
//
// Last, the wrappers' binary resolution (phase 0 increment 0.7a), run under
// /bin/sh: the codex wrapper's $PATH fallback skips generated bin dirs (its own
// and a foreign one), its self-exec guard refuses a shim (127, no loop), a
// missing codex is 127 with the not-found line; the agent wrapper rendered with
// no Cursor CLI ("") runs a user `agent` with its argv untouched, and adds
// --plugin-dir only for the Cursor CLI.
//
// And the `claude` file shim (0.7b): its admin list equals the session runner's
// set (imported here; no server module may import the runner), it resolves and
// guards like the codex wrapper (a bare REPORT_VIEWER_REAL_CLAUDE falls back to
// $PATH, no self-exec loop), and its nesting guard (run under `script` for a
// TTY: BSD argv on macOS, util-linux -c on Linux) passes a pipe, a TTY stdin
// with stdout redirected, CLAUDECODE, an admin first argument and
// -p/--print/-h/-v through untouched, while an interactive call gets
// --settings, or the session runner when REPORT_VIEWER_CLAUDE_ACCOUNTS_URL is
// set.
//
// The Codex options (phase 0 increment 0.7c): the golden render carries the
// owner's (inputs.json: ultra + the legacy overrides), and the default render
// drops exactly those four args while keeping both root hooks and their trust.
//
// Last, the zdotdir rc's order (phase 0 increment 0.11): a recovery notice
// prints before the resumed command runs, in the text and under zsh -f.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { CLAUDE_ADMIN_SUBCOMMANDS, ensureViewerTerminalFiles, renderViewerBinFiles, viewerPaths } from "../viewer-bin.js";
import { shellQuote } from "../src/server/core/shell.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(HERE, "fixtures", "viewer-bin");
const SHA_FILE = path.join(HERE, "fixtures", "viewer-bin.sha256");
const INPUTS_FILE = path.join(HERE, "fixtures", "viewer-bin.inputs.json");
const SHIMS_DIR = path.join(HERE, "shims");
// The session runner is the cswap-accounts plugin's root entry (3.18),
// export-ignored: a published tree has none, and the shim's admin set has
// nothing to match.
const RUNNER = path.join(HERE, "..", "claude-session-runner.js");
const sessionRunner = fs.existsSync(RUNNER) ? await import("../claude-session-runner.js") : null;

const inputs = JSON.parse(fs.readFileSync(INPUTS_FILE, "utf8"));
const manifest = JSON.parse(fs.readFileSync(SHA_FILE, "utf8"));

// Render exactly as the fixture was captured: fixed bin dir + realAgent + locale,
// node execPath left as the {{NODE}} placeholder (the one machine-specific value),
// and the owner's Codex options (0.7c), so the golden bytes are today's args.
const paths = viewerPaths(inputs.binDir, {
  realAgent: inputs.realAgent,
  nodeExecPath: "{{NODE}}",
  locale: inputs.locale,
});
const codexOptions = { codexEffort: inputs.codexEffort, codexLegacyOverrides: inputs.codexLegacyOverrides };
const files = renderViewerBinFiles({ paths, ...codexOptions });

// --- path set ---
const renderedPaths = [...files.keys()].sort();
const fixturePaths = Object.keys(manifest).sort();
check(
  `same file set (${renderedPaths.length} files)`,
  JSON.stringify(renderedPaths) === JSON.stringify(fixturePaths),
  renderedPaths.length === fixturePaths.length
    ? ""
    : `rendered ${renderedPaths.length} vs fixture ${fixturePaths.length}`,
);

// --- byte identity + mode per file ---
for (const rel of fixturePaths) {
  const entry = files.get(rel);
  if (!entry) {
    check(`byte-identical: ${rel}`, false, "missing from render");
    continue;
  }
  const sha = createHash("sha256").update(entry.text).digest("hex");
  const shaOk = sha === manifest[rel].sha256;
  check(`byte-identical: ${rel}`, shaOk, shaOk ? "" : `sha ${sha.slice(0, 12)} != ${manifest[rel].sha256.slice(0, 12)}`);
  check(`mode ${manifest[rel].mode.toString(8)}: ${rel}`, entry.mode === manifest[rel].mode, `${entry.mode.toString(8)}`);
}

// --- the golden fixture files on disk match their recorded sha (self-consistency) ---
for (const rel of fixturePaths) {
  const disk = fs.readFileSync(path.join(FIXTURE_DIR, rel), "utf8");
  const sha = createHash("sha256").update(disk).digest("hex");
  check(`fixture-file intact: ${rel}`, sha === manifest[rel].sha256);
}

// --- the Codex options (phase 0 increment 0.7c): the default render keeps the
// hooks and their trust and drops only the owner's preferences ---
{
  check("fixture inputs carry the owner's Codex options",
    inputs.codexEffort === "ultra" && inputs.codexLegacyOverrides === true);
  const codexArgs = (text) => [...text.matchAll(/-c '([^']*)'/g)].map((match) => match[1]);
  const LEGACY = ['tui.status_line=["model-with-reasoning","context-remaining"]', "tui.terminal_title=[]", "notify=[]"];
  const EFFORT = 'model_reasoning_effort="ultra"';
  const stock = renderViewerBinFiles({ paths });
  const effortOnly = renderViewerBinFiles({ paths, codexEffort: "ultra" });
  const legacyOnly = renderViewerBinFiles({ paths, codexLegacyOverrides: true });
  for (const rel of ["codex", "zdotdir/.zshrc"]) {
    const owner = codexArgs(files.get(rel).text);
    const plain = codexArgs(stock.get(rel).text);
    check(`${rel}: the owner render has the effort and every legacy override`,
      owner.includes(EFFORT) && LEGACY.every((arg) => owner.includes(arg)), owner.slice(0, 4).join(" | "));
    check(`${rel}: the default render has no effort, status line, title or notify override`,
      plain.length > 0 && !plain.some((arg) => arg.startsWith("model_reasoning_effort=") || arg.startsWith("tui.") || arg.startsWith("notify=")),
      plain.join(" | ").slice(0, 200));
    check(`${rel}: the default render keeps both root hooks and their trust`,
      plain.some((arg) => arg.startsWith("hooks.SessionStart=")) && plain.some((arg) => arg.startsWith("hooks.Stop="))
        && plain.some((arg) => /^hooks\.state=\{.*session_start.*trusted_hash="sha256:[0-9a-f]{64}".*stop.*trusted_hash="sha256:[0-9a-f]{64}"/.test(arg)));
    check(`${rel}: the default render is the owner render minus exactly those four`,
      JSON.stringify(plain) === JSON.stringify(owner.filter((arg) => arg !== EFFORT && !LEGACY.includes(arg))));
    const effort = codexArgs(effortOnly.get(rel).text);
    check(`${rel}: an effort alone renders only the effort`,
      JSON.stringify(effort) === JSON.stringify([EFFORT, ...plain]));
    const legacy = codexArgs(legacyOnly.get(rel).text);
    check(`${rel}: the legacy flag alone renders only the three overrides`,
      JSON.stringify(legacy) === JSON.stringify([...LEGACY, ...plain]));
  }
  const differing = [...stock.keys()].filter((rel) => stock.get(rel).text !== files.get(rel).text).sort();
  check("the Codex options change only the codex wrapper and the zshrc",
    JSON.stringify(differing) === JSON.stringify(["codex", "zdotdir/.zshrc"]), differing.join(","));
}

// --- node --check the generated .cjs (shebang line is ignored by node) ---
{
  const cjs = path.join(SHIMS_DIR, "claude-stop-fence.cjs");
  const res = spawnSync(process.execPath, ["--check", cjs], { encoding: "utf8" });
  check("node --check claude-stop-fence.cjs", res.status === 0, (res.stderr || "").trim().slice(0, 120));
}

// --- shellcheck each RENDERED .sh (best-effort; skip if shellcheck absent) ---
{
  let shellcheck = null;
  try {
    shellcheck = execFileSync("command", ["-v", "shellcheck"], {
      shell: "/bin/sh",
      encoding: "utf8",
    }).trim();
  } catch {
    shellcheck = null;
  }
  if (!shellcheck) {
    check("shellcheck rendered .sh (SKIPPED — shellcheck not installed)", true);
  } else {
    // Render with REAL, valid paths (not the {{NODE}} byte-identity placeholder)
    // so shellcheck sees real shell. Fail only on `error` severity (syntax) — the
    // shims carry pre-existing style patterns and shellcheck isn't a repo dep.
    const lintFiles = renderViewerBinFiles({
      paths: viewerPaths(inputs.binDir, {
        realAgent: inputs.realAgent,
        nodeExecPath: process.execPath,
        locale: inputs.locale,
      }),
      ...codexOptions,
    });
    let bad = 0;
    for (const [rel, { text }] of lintFiles) {
      if (rel.endsWith(".json") || rel.endsWith(".cjs")) continue;
      if (!/^#!.*\bsh\b/.test(text)) continue; // sh/zsh-ish only
      const res = spawnSync(shellcheck, ["-s", "sh", "-S", "error", "-"], {
        input: text,
        encoding: "utf8",
      });
      if (res.status !== 0) {
        bad += 1;
        process.stdout.write(`     shellcheck ${rel}:\n${(res.stdout || res.stderr).split("\n").slice(0, 8).join("\n")}\n`);
      }
    }
    check("shellcheck rendered shell shims: no syntax errors", bad === 0, bad ? `${bad} failed` : "");
  }
}

// --- the writer: write-if-changed over a temp bin dir ---
{
  process.env.SCRIPTORIUM_CURSOR_HOOKS = "0";
  process.env.REPORT_VIEWER_CURSOR_HOOKS = "0";
  const tmpRoot = tmpDir("viewer-bin");
  // umask 077: a writer that leaves a data file's mode to the default (0o666 &
  // ~umask) lands it 0600, which the exact-mode checks below catch. Under the
  // usual 022 that default happens to equal 0644, so the omission would pass.
  const savedUmask = process.umask(0o077);
  const realRenameSync = fs.renameSync;
  try {
    const binDir = path.join(tmpRoot, "bin");
    const writePaths = viewerPaths(binDir, {
      realAgent: inputs.realAgent,
      nodeExecPath: process.execPath,
      locale: inputs.locale,
    });
    const expected = renderViewerBinFiles({ paths: writePaths });
    const all = [...expected.keys()].sort();
    const abs = (rel) => path.join(binDir, rel);
    const statOf = (rel) => fs.statSync(abs(rel), { bigint: true });
    const tmpResidue = () =>
      fs.readdirSync(binDir, { recursive: true }).filter((n) => String(n).endsWith(".tmp"));
    const sameList = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    // A managed file must already carry its final mode when it becomes visible:
    // check the tmp at its rename (a chmod after the rename would briefly expose
    // a non-executable shim). atomic-json renames through this same fs object.
    let managedRenames = 0;
    const renameModeMisses = [];
    fs.renameSync = (from, to) => {
      const want = expected.get(path.relative(binDir, String(to)))?.mode;
      if (want != null) {
        managedRenames += 1;
        try {
          const got = fs.statSync(from).mode & 0o777;
          if (got !== want) renameModeMisses.push(`${path.relative(binDir, String(to))}=${got.toString(8)}`);
        } catch {
          // A missing tmp: the real rename below reports it.
        }
      }
      return realRenameSync(from, to);
    };

    // (a) fresh dir: every file created with its exact bytes + mode.
    const first = ensureViewerTerminalFiles({ paths: writePaths });
    check(`writer: first run writes all ${all.length} files`, sameList(first, all), `${first.length}`);
    const exact = all.every((rel) => {
      const st = fs.statSync(abs(rel));
      return (st.mode & 0o777) === expected.get(rel).mode &&
        fs.readFileSync(abs(rel), "utf8") === expected.get(rel).text;
    });
    check("writer: first run lands exact bytes + mode for every file", exact);
    check("writer: first run leaves no .tmp", tmpResidue().length === 0, tmpResidue().join(","));

    // (b) unchanged second run: nothing rewritten, inode + mtime preserved.
    const before = new Map(all.map((rel) => [rel, statOf(rel)]));
    const second = ensureViewerTerminalFiles({ paths: writePaths });
    check("writer: unchanged second run rewrites nothing", second.length === 0, second.join(","));
    const untouched = all.filter((rel) => {
      const a = before.get(rel);
      const b = statOf(rel);
      return a.ino === b.ino && a.mtimeNs === b.mtimeNs;
    });
    check("writer: unchanged second run keeps every inode + mtime", untouched.length === all.length,
      all.filter((rel) => !untouched.includes(rel)).join(","));

    // (c) drift: an exe chmodded 644 with unchanged bytes, a data file chmodded
    // 600, a content change (with an fd held open on the old inode), a deleted
    // file. Exactly those four are rewritten; the rest stay byte-for-byte put.
    const exeRel = "agent-stop";
    const dataRel = "claude-hooks.json";
    const editRel = "rv-signal-post";
    const goneRel = path.join("zdotdir", ".zshrc");
    check("writer: drift targets are managed files",
      [exeRel, dataRel, editRel, goneRel].every((rel) => expected.has(rel)) &&
        expected.get(exeRel).mode === 0o755 && expected.get(editRel).mode === 0o755 &&
        expected.get(dataRel).mode === 0o644);
    fs.chmodSync(abs(exeRel), 0o644);
    fs.chmodSync(abs(dataRel), 0o600);
    fs.writeFileSync(abs(editRel), "#!/bin/sh\nexit 0 # stale\n");
    const staleFd = fs.openSync(abs(editRel), "r");
    const editInode = statOf(editRel).ino;
    fs.rmSync(abs(goneRel));
    const beforeDrift = new Map(all.map((rel) => [rel, fs.existsSync(abs(rel)) ? statOf(rel) : null]));
    const third = ensureViewerTerminalFiles({ paths: writePaths });
    check("writer: drift run rewrites exactly the 4 drifted files",
      sameList(third, [exeRel, dataRel, editRel, goneRel]), third.join(","));
    check("writer: 644 exe with unchanged bytes repaired to 755",
      (fs.statSync(abs(exeRel)).mode & 0o777) === 0o755);
    check("writer: 600 data file restored to 644",
      (fs.statSync(abs(dataRel)).mode & 0o777) === 0o644);
    check("writer: changed shim rewritten with exact bytes + 755",
      fs.readFileSync(abs(editRel), "utf8") === expected.get(editRel).text &&
        (fs.statSync(abs(editRel)).mode & 0o777) === 0o755);
    check("writer: changed shim replaced by rename (new inode)", statOf(editRel).ino !== editInode);
    {
      const buf = Buffer.alloc(64);
      const n = fs.readSync(staleFd, buf, 0, buf.length, 0);
      fs.closeSync(staleFd);
      check("writer: an fd open on the old inode still reads the old bytes",
        buf.subarray(0, n).toString("utf8") === "#!/bin/sh\nexit 0 # stale\n");
    }
    check("writer: deleted file regenerated",
      fs.readFileSync(abs(goneRel), "utf8") === expected.get(goneRel).text &&
        (fs.statSync(abs(goneRel)).mode & 0o777) === 0o644);
    const keptPut = all
      .filter((rel) => !third.includes(rel))
      .every((rel) => {
        const a = beforeDrift.get(rel);
        const b = statOf(rel);
        return a && a.ino === b.ino && a.mtimeNs === b.mtimeNs;
      });
    check("writer: non-drifted files keep inode + mtime through the drift run", keptPut);
    check("writer: drift run leaves no .tmp", tmpResidue().length === 0, tmpResidue().join(","));
    check(
      "writer: every managed file has its final mode before its rename",
      managedRenames >= all.length + 4 && renameModeMisses.length === 0,
      `renames=${managedRenames} misses=${renameModeMisses.join(",") || "none"}`,
    );

    // (d) a write that cannot land (a directory squatting on a shim path) rethrows
    // and still leaves no .tmp sibling behind.
    const blockRel = "codex-stop";
    fs.rmSync(abs(blockRel));
    fs.mkdirSync(abs(blockRel));
    let threw = false;
    try {
      ensureViewerTerminalFiles({ paths: writePaths });
    } catch {
      threw = true;
    }
    check("writer: a failed write rethrows", threw);
    check("writer: a failed write leaves no .tmp", tmpResidue().length === 0, tmpResidue().join(","));
  } finally {
    fs.renameSync = realRenameSync;
    process.umask(savedUmask);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// --- the wrappers' binary resolution (0.7a) ---------------------------------
{
  const tmpRoot = tmpDir("viewer-bin-shims");
  try {
    const render = (binDir, realAgent) => {
      const rendered = renderViewerBinFiles({
        paths: viewerPaths(binDir, { realAgent, nodeExecPath: process.execPath, locale: inputs.locale }),
      });
      for (const [rel, { text, mode }] of rendered) {
        fs.mkdirSync(path.dirname(path.join(binDir, rel)), { recursive: true });
        fs.writeFileSync(path.join(binDir, rel), text, { mode });
      }
      return rendered;
    };
    const own = path.join(tmpRoot, "own");
    const foreign = path.join(tmpRoot, "foreign");
    const rendered = render(own, "");
    render(foreign, "");
    const script = (dir, name, body) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return path.join(dir, name);
    };
    const fakeCodex = script(path.join(tmpRoot, "fake"), "codex", 'echo "FAKE-CODEX $*"');
    const userAgent = script(path.join(tmpRoot, "user"), "agent", 'printf "USER-AGENT|%s" "$*"');
    const cursorCli = script(path.join(tmpRoot, "cursor"), "cursor-agent", 'printf "CURSOR|%s" "$*"');
    const run = (file, args, env) => spawnSync(file, args, {
      encoding: "utf8", timeout: 10_000, env: { HOME: tmpRoot, ...env },
    });
    const sysPath = "/usr/bin:/bin";
    {
      const res = run(path.join(own, "codex"), ["--version"], {
        PATH: [own, foreign, path.dirname(fakeCodex), sysPath].join(":"), REPORT_VIEWER_REAL_CODEX: "",
      });
      check("codex wrapper: with no REAL_CODEX, $PATH minus generated bin dirs (own + foreign) finds the real one",
        res.status === 0 && res.stdout.startsWith("FAKE-CODEX ") && res.stdout.trim().endsWith("--version"),
        `${res.status} ${(res.stdout + res.stderr).slice(0, 120)}`);
    }
    for (const [label, target] of [["itself", path.join(own, "codex")], ["a foreign shim", path.join(foreign, "codex")]]) {
      const res = run(path.join(own, "codex"), ["--version"], { PATH: sysPath, REPORT_VIEWER_REAL_CODEX: target });
      check(`codex wrapper: the self-exec guard refuses ${label} (127, no loop)`,
        res.status === 127 && /refusing to run .*report-viewer shim/.test(res.stderr) && !res.error,
        `${res.status} ${res.error?.code || ""} ${res.stderr.trim().slice(0, 120)}`);
    }
    {
      const link = path.join(tmpRoot, "fake", "codex-link");
      fs.symlinkSync(path.join(own, "codex"), link);
      const res = run(path.join(own, "codex"), [], { PATH: sysPath, REPORT_VIEWER_REAL_CODEX: link });
      check("codex wrapper: the guard sees through a symlink to itself (-ef)", res.status === 127 && !res.error,
        `${res.status} ${res.stderr.trim().slice(0, 120)}`);
    }
    {
      // A bare override is not a path: from a cwd holding a `codex` entry, -x and
      // -ef would test that entry while exec looked the name up on $PATH and
      // found this wrapper again (an endless self-exec). It falls back to the scan.
      const cwd = path.join(tmpRoot, "repo");
      fs.mkdirSync(path.join(cwd, "codex"), { recursive: true });
      fs.mkdirSync(path.join(cwd, "cursor-agent"), { recursive: true });
      const bare = (file, env) => spawnSync(file, ["x"], { cwd, encoding: "utf8", timeout: 5_000, env: { HOME: tmpRoot, ...env } });
      const codexRes = bare(path.join(own, "codex"), {
        PATH: [own, path.dirname(fakeCodex), sysPath].join(":"), REPORT_VIEWER_REAL_CODEX: "codex",
      });
      const agentRes = bare(path.join(own, "cursor-agent"), {
        PATH: [own, path.dirname(cursorCli), sysPath].join(":"), REPORT_VIEWER_REAL_AGENT: "cursor-agent",
      });
      check("codex/agent wrappers: a bare REAL_* override runs the scanned binary (no self-exec loop)",
        codexRes.status === 0 && !codexRes.error && codexRes.stdout.startsWith("FAKE-CODEX ") && codexRes.stdout.trim().endsWith(" x") &&
          agentRes.status === 0 && !agentRes.error && agentRes.stdout === "CURSOR|x",
        `${codexRes.status} ${codexRes.error?.code || ""} ${codexRes.stdout.trim().slice(-40)} | ${agentRes.status} ${agentRes.error?.code || ""} ${agentRes.stdout}`);
    }
    {
      const res = run(path.join(own, "codex"), [], { PATH: [own, foreign, sysPath].join(":") });
      check("codex wrapper: no codex anywhere -> 127 with the not-found line",
        res.status === 127 && res.stderr.includes("codex: not found on PATH"), `${res.status} ${res.stderr.trim()}`);
    }
    check("agent wrapper: rendered with no Cursor CLI, the default is \"\"",
      rendered.get("agent").text.includes('CURSOR_CLI="${REPORT_VIEWER_REAL_AGENT:-}"'));
    {
      const res = run(path.join(own, "agent"), ["hello", "world"], {
        PATH: [own, foreign, path.dirname(userAgent), sysPath].join(":"), REPORT_VIEWER_REAL_AGENT: "",
      });
      check("agent wrapper: no Cursor CLI -> a user `agent` on PATH runs with its argv untouched",
        res.status === 0 && res.stdout === "USER-AGENT|hello world", `${res.status} ${res.stdout}${res.stderr}`);
    }
    {
      const res = run(path.join(own, "cursor-agent"), ["x"], {
        PATH: [own, path.dirname(userAgent), sysPath].join(":"), REPORT_VIEWER_REAL_AGENT: cursorCli,
        REPORT_VIEWER_CURSOR_PLUGIN: "/plugin",
      });
      check("agent wrapper: the Cursor CLI (REAL_AGENT) gets --plugin-dir",
        res.status === 0 && res.stdout === "CURSOR|--plugin-dir /plugin x", `${res.status} ${res.stdout}${res.stderr}`);
    }
    {
      const res = run(path.join(own, "cursor-agent"), [], { PATH: [own, path.dirname(userAgent), sysPath].join(":") });
      check("agent wrapper: looks up its own name (no cursor-agent -> 127, never the user's `agent`)",
        res.status === 127 && res.stderr.includes("cursor-agent: not found on PATH"), `${res.status} ${res.stderr.trim()}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// --- the claude file shim (0.7b) --------------------------------------------
{
  if (sessionRunner) {
    const ours = [...CLAUDE_ADMIN_SUBCOMMANDS].sort();
    const runners = [...sessionRunner.CLAUDE_ADMINISTRATIVE_SUBCOMMANDS].sort();
    check("claude shim: CLAUDE_ADMIN_SUBCOMMANDS equals the session runner's admin set",
      JSON.stringify(ours) === JSON.stringify(runners),
      `only here: ${ours.filter((w) => !runners.includes(w)).join(",") || "-"}; only in the runner: ${runners.filter((w) => !ours.includes(w)).join(",") || "-"}`);
    check("claude shim: the runner treats every one of them as unmanaged",
      CLAUDE_ADMIN_SUBCOMMANDS.every((word) => !sessionRunner.isManagedClaudeInvocation([word])));
  }

  const tmpRoot = tmpDir("viewer-bin-claude");
  try {
    const render = (binDir) => {
      for (const [rel, { text, mode }] of renderViewerBinFiles({
        paths: viewerPaths(binDir, { realAgent: "", nodeExecPath: process.execPath, locale: inputs.locale }),
      })) {
        fs.mkdirSync(path.dirname(path.join(binDir, rel)), { recursive: true });
        fs.writeFileSync(path.join(binDir, rel), text, { mode });
      }
      return path.join(binDir, "claude");
    };
    const shim = render(path.join(tmpRoot, "own"));
    const foreignShim = render(path.join(tmpRoot, "foreign"));
    const script = (name, body) => {
      const file = path.join(tmpRoot, "fake", name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return file;
    };
    // Each fake records what it was run with; nothing reaches the terminal.
    const record = path.join(tmpRoot, "argv");
    const realClaude = script("claude", 'printf "CLAUDE|%s" "$*" > "$RV_PROBE_RECORD"');
    const fakeNode = script("node", 'printf "NODE|%s|%s" "$REPORT_VIEWER_REAL_CLAUDE" "$*" > "$RV_PROBE_RECORD"');
    const runner = path.join(tmpRoot, "fake", "runner.js");
    fs.writeFileSync(runner, "");
    const sysPath = "/usr/bin:/bin";
    const baseEnv = {
      HOME: tmpRoot, PATH: sysPath, RV_PROBE_RECORD: record,
      REPORT_VIEWER_REAL_CLAUDE: realClaude, REPORT_VIEWER_CLAUDE_SETTINGS: "/hooks.json",
    };
    // `tty` runs the shim under script(1), so its stdin and stdout are a pty;
    // `ttyOut: false` then points its stdout at /dev/null (stdin stays the pty).
    // BSD script (macOS) takes the command as argv; util-linux script (Linux)
    // takes one string for $SHELL -c (unset here: /bin/sh), so each word is
    // shellQuoted, and -e returns the command's exit status.
    const underScript = (command) => (process.platform === "linux"
      ? ["-q", "-e", "-c", command.map(shellQuote).join(" "), "/dev/null"]
      : ["-q", "/dev/null", ...command]);
    const run = (args, env = {}, { tty = true, ttyOut = true, cwd } = {}) => {
      fs.rmSync(record, { force: true });
      const command = ttyOut ? [shim, ...args] : ["/bin/sh", "-c", '"$0" "$@" > /dev/null', shim, ...args];
      const [file, argv] = tty ? ["/usr/bin/script", underScript(command)] : [shim, args];
      const res = spawnSync(file, argv, {
        encoding: "utf8", timeout: 10_000, cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...baseEnv, ...env },
      });
      return { ...res, recorded: fs.existsSync(record) ? fs.readFileSync(record, "utf8") : null };
    };
    {
      const res = run(["x"]);
      check("claude shim: an interactive call (a TTY) gets --settings",
        res.recorded === "CLAUDE|--settings /hooks.json x", `${res.recorded} ${res.stderr.trim()}`);
    }
    {
      const res = run(["x"], {}, { tty: false });
      check("claude shim: no TTY (a pipe) -> the real claude, argv untouched", res.status === 0 && res.recorded === "CLAUDE|x",
        `${res.status} ${res.recorded} ${res.stderr.trim()}`);
    }
    {
      // `claude x > notes.txt` or `out=$(claude x)` typed at an interactive prompt.
      const res = run(["x"], {}, { ttyOut: false });
      check("claude shim: a TTY stdin but stdout not a TTY -> the real claude, argv untouched",
        res.status === 0 && res.recorded === "CLAUDE|x", `${res.status} ${res.recorded} ${res.stderr.trim()}`);
    }
    {
      const res = run(["x"], { CLAUDECODE: "1" });
      check("claude shim: CLAUDECODE set -> untouched", res.recorded === "CLAUDE|x", `${res.recorded}`);
    }
    const passThrough = [["-p", "hi"], ["--print", "hi"], ["--print=text", "hi"], ["--model", "m", "-p", "hi"], ["-h"], ["--help"],
      ["-v"], ["--version"], ...CLAUDE_ADMIN_SUBCOMMANDS.map((word) => [word, "list"])];
    const touched = passThrough.map((args) => [args, run(args).recorded]).filter(([args, got]) => got !== `CLAUDE|${args.join(" ")}`);
    check(`claude shim: -p/--print/--print=*/-h/--help/-v/--version anywhere and an admin first argument -> untouched (${passThrough.length} cases)`,
      touched.length === 0, touched.map(([args, got]) => `${args.join(" ")} => ${got}`).join("; "));
    {
      const res = run(["x", "mcp"]);
      check("claude shim: an admin word that is not the first argument still gets --settings",
        res.recorded === "CLAUDE|--settings /hooks.json x mcp", `${res.recorded}`);
    }
    const runnerEnv = {
      REPORT_VIEWER_CLAUDE_ACCOUNTS_URL: "http://127.0.0.1:9/api/terminals/t1/claude-accounts",
      REPORT_VIEWER_CLAUDE_SESSION_RUNNER: runner, REPORT_VIEWER_NODE: fakeNode,
    };
    {
      const res = run(["x"], runnerEnv);
      check("claude shim: REPORT_VIEWER_CLAUDE_ACCOUNTS_URL set -> the session runner, with the resolved claude",
        res.recorded === `NODE|${realClaude}|${runner} --settings /hooks.json x`, `${res.recorded} ${res.stderr.trim()}`);
    }
    {
      const res = run(["-p", "hi"], runnerEnv);
      check("claude shim: a pass-through call never reaches the session runner", res.recorded === "CLAUDE|-p hi", `${res.recorded}`);
    }
    {
      const res = run(["x"], { REPORT_VIEWER_REAL_CLAUDE: "", PATH: [path.dirname(shim), path.dirname(foreignShim), path.dirname(realClaude), sysPath].join(":") },
        { tty: false });
      check("claude shim: with no REAL_CLAUDE, $PATH minus generated bin dirs (own + foreign) finds the real one",
        res.status === 0 && res.recorded === "CLAUDE|x", `${res.status} ${res.recorded} ${res.stderr.trim()}`);
    }
    {
      // A bare name (REPORT_VIEWER_CLAUDE_BIN=claude, say) with a claude/ dir in
      // the cwd: -x passes there, but exec would find this shim on $PATH again.
      const cwd = path.join(tmpRoot, "bare-cwd");
      fs.mkdirSync(path.join(cwd, "claude"), { recursive: true });
      const res = run(["x"], { REPORT_VIEWER_REAL_CLAUDE: "claude", PATH: [path.dirname(shim), path.dirname(realClaude), sysPath].join(":") },
        { tty: false, cwd });
      check("claude shim: a bare REAL_CLAUDE is not a path ($PATH finds the real one; no self-exec loop)",
        res.status === 0 && res.recorded === "CLAUDE|x" && !res.error, `${res.status} ${res.error?.code || ""} ${res.recorded} ${res.stderr.trim()}`);
    }
    for (const [label, target] of [["itself", shim], ["a foreign shim", foreignShim]]) {
      const res = run(["x"], { REPORT_VIEWER_REAL_CLAUDE: target }, { tty: false });
      check(`claude shim: the self-exec guard refuses ${label} (127, no loop)`,
        res.status === 127 && /refusing to run .*report-viewer shim/.test(res.stderr) && !res.error,
        `${res.status} ${res.error?.code || ""} ${res.stderr.trim().slice(0, 120)}`);
    }
    {
      const res = run(["x"], { REPORT_VIEWER_REAL_CLAUDE: "", PATH: [path.dirname(foreignShim), path.dirname(shim), sysPath].join(":") },
        { tty: false });
      check("claude shim: no claude anywhere -> 127 with the not-found line",
        res.status === 127 && res.stderr.includes("claude: not found on PATH") && res.recorded === null, `${res.status} ${res.stderr.trim()}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// --- the rc prints a recovery notice BEFORE the resume it runs (phase 0 0.11) ---
// A successful ask-mode recovery carries both REPORT_VIEWER_AGENT_RESUME_NOTICE
// and _COMMAND: the notice must reach the pane before the agent starts, never
// only after it exits. Text order in the golden render, then the rendered rc
// sourced by zsh -f (a temp HOME, so no user ~/.zshrc; a stub agent-signal).
{
  const rc = files.get("zdotdir/.zshrc")?.text || "";
  const noticeAt = rc.indexOf('if [ -n "${REPORT_VIEWER_AGENT_RESUME_NOTICE:-}" ]; then');
  const resumeAt = rc.indexOf('if [ -n "${REPORT_VIEWER_AGENT_RESUME_COMMAND:-}" ]; then');
  const evalAt = rc.indexOf('eval "$__rv_agent_resume_command"');
  check("zshrc: the NOTICE block comes before the resume block and its eval",
    noticeAt !== -1 && resumeAt !== -1 && evalAt !== -1 && noticeAt < resumeAt && resumeAt < evalAt,
    `notice=${noticeAt} resume=${resumeAt} eval=${evalAt}`);
  const zsh = ["/bin/zsh", "/usr/bin/zsh"].find((file) => fs.existsSync(file));
  if (!zsh) {
    check("zshrc: the notice prints before the resumed command runs (SKIPPED: no zsh)", true);
  } else {
    const tmpRoot = tmpDir("viewer-bin-rc");
    try {
      const binDir = path.join(tmpRoot, "bin");
      fs.mkdirSync(binDir);
      fs.writeFileSync(path.join(binDir, "agent-signal"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const rcFile = path.join(tmpRoot, "rc.zsh");
      fs.writeFileSync(rcFile, rc);
      const res = spawnSync(zsh, ["-f", "-c", `source ${JSON.stringify(rcFile)}`], {
        encoding: "utf8", timeout: 10_000, cwd: tmpRoot,
        env: {
          HOME: tmpRoot, PATH: "/usr/bin:/bin", REPORT_VIEWER_BIN_DIR: binDir,
          REPORT_VIEWER_AGENT_RESUME_NOTICE: "resumed in ask mode: fixture notice",
          REPORT_VIEWER_AGENT_RESUME_COMMAND: "print -r -- FIXTURE-AGENT-RAN",
        },
      });
      const out = res.stdout || "";
      const printedAt = out.indexOf("report-viewer: resumed in ask mode: fixture notice");
      const ranAt = out.indexOf("FIXTURE-AGENT-RAN");
      check("zshrc: the notice prints before the resumed command runs (once)",
        res.status === 0 && printedAt !== -1 && ranAt !== -1 && printedAt < ranAt &&
          out.indexOf("report-viewer:", printedAt + 1) === -1,
        `${res.status} ${JSON.stringify(out.slice(0, 200))} ${(res.stderr || "").trim().slice(0, 120)}`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

// --- the user's ~/.zshenv and a ZDOTDIR it sets (phase 0 increment 0.7d) ---------
// ZDOTDIR points zsh at the generated rc, so zsh itself never reads ~/.zshenv:
// the generated .zshenv saves our ZDOTDIR, sources the user's with ZDOTDIR
// unset (as plain zsh runs it), records a ZDOTDIR it set as __rv_user_zdotdir
// and re-exports ours; the generated .zshrc then sources that dir's .zshrc
// (with the user's ZDOTDIR in place while it runs). The text order, then a
// real interactive zsh on the rendered pair.
{
  const env = files.get("zdotdir/.zshenv")?.text || "";
  const at = (needle) => env.indexOf(needle);
  const saveAt = at('__rv_zdotdir="$ZDOTDIR"');
  const unsetAt = at("unset ZDOTDIR");
  const sourceAt = at('source "$HOME/.zshenv"');
  const recordAt = at('typeset -g __rv_user_zdotdir=');
  const restoreAt = at('export ZDOTDIR="$__rv_zdotdir"');
  const pathAt = at('export PATH="$REPORT_VIEWER_BIN_DIR:$PATH"');
  check("zshenv: saves ZDOTDIR, sources ~/.zshenv with it unset, records a user ZDOTDIR, re-exports ours, then our PATH",
    saveAt === 0 && saveAt < unsetAt && unsetAt < sourceAt && sourceAt < recordAt && recordAt < restoreAt && restoreAt < pathAt,
    `save=${saveAt} unset=${unsetAt} source=${sourceAt} record=${recordAt} restore=${restoreAt} path=${pathAt}`);
  const zsh = ["/bin/zsh", "/usr/bin/zsh"].find((file) => fs.existsSync(file));
  if (!zsh) {
    check("zshenv: a user ~/.zshenv and its ZDOTDIR reach the shell (SKIPPED: no zsh)", true);
  } else {
    const tmpRoot = tmpDir("viewer-bin-zshenv");
    try {
      const binDir = path.join(tmpRoot, "bin");
      const ours = path.join(binDir, "zdotdir");
      fs.mkdirSync(ours, { recursive: true });
      fs.writeFileSync(path.join(binDir, "agent-signal"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(ours, ".zshenv"), env);
      fs.writeFileSync(path.join(ours, ".zshrc"), files.get("zdotdir/.zshrc")?.text || "");
      const run = (home) => {
        const res = spawnSync(zsh, ["-i", "-c",
          'print -r -- "RV|${RV_ZSHENV:-no}|${RV_RC_ZDOTDIR:-none}|${RV_HOME_RC:-no}|$ZDOTDIR|${(t)ZDOTDIR}|${__rv_user_zdotdir:-none}|${PATH%%:*}"'], {
          encoding: "utf8", timeout: 10_000, cwd: tmpRoot,
          env: { HOME: home, PATH: "/usr/bin:/bin", ZDOTDIR: ours, REPORT_VIEWER_BIN_DIR: binDir, TERM: "dumb" },
        });
        const line = (res.stdout || "").split("\n").find((text) => text.includes("RV|")) || "";
        return { res, fields: line.slice(line.indexOf("RV|")).split("|").slice(1) };
      };
      // A: ~/.zshenv exports RV_ZSHENV=1 and moves ZDOTDIR; its .zshrc records
      // the ZDOTDIR it ran under; ~/.zshrc must NOT run (zsh reads ZDOTDIR's).
      const homeA = path.join(tmpRoot, "home-a");
      fs.mkdirSync(path.join(homeA, "zdot"), { recursive: true });
      fs.writeFileSync(path.join(homeA, ".zshenv"), 'export RV_ZSHENV=1\nZDOTDIR="$HOME/zdot"\n');
      fs.writeFileSync(path.join(homeA, "zdot", ".zshrc"), 'RV_RC_ZDOTDIR="$ZDOTDIR"\n');
      fs.writeFileSync(path.join(homeA, ".zshrc"), "RV_HOME_RC=1\n");
      const a = run(homeA);
      check("zshenv: ~/.zshenv runs; its ZDOTDIR's .zshrc runs under that ZDOTDIR; ours is re-exported, bin dir first",
        JSON.stringify(a.fields) === JSON.stringify(["1", path.join(homeA, "zdot"), "no", ours, "scalar-export", path.join(homeA, "zdot"), binDir]),
        `${a.res.status} ${JSON.stringify(a.fields)} ${(a.res.stderr || "").trim().slice(0, 160)}`);
      // B: no ~/.zshenv: ~/.zshrc runs and no user ZDOTDIR is recorded.
      const homeB = path.join(tmpRoot, "home-b");
      fs.mkdirSync(homeB);
      fs.writeFileSync(path.join(homeB, ".zshrc"), "RV_HOME_RC=1\n");
      const b = run(homeB);
      check("zshenv: without ~/.zshenv, ~/.zshrc runs and ZDOTDIR stays ours",
        JSON.stringify(b.fields) === JSON.stringify(["no", "none", "1", ours, "scalar-export", "none", binDir]),
        `${b.res.status} ${JSON.stringify(b.fields)} ${(b.res.stderr || "").trim().slice(0, 160)}`);
      // C: the guarded XDG bootstrap keeps an existing ZDOTDIR and sources
      // $ZDOTDIR/.zshenv. Run with ours in place it would source the generated
      // .zshenv again, forever; with ZDOTDIR unset it picks ~/xdg like plain zsh.
      const homeC = path.join(tmpRoot, "home-c");
      fs.mkdirSync(path.join(homeC, "xdg"), { recursive: true });
      fs.writeFileSync(path.join(homeC, ".zshenv"),
        'export ZDOTDIR="${ZDOTDIR:-$HOME/xdg}"\n[ -f "$ZDOTDIR/.zshenv" ] && source "$ZDOTDIR/.zshenv"\n');
      fs.writeFileSync(path.join(homeC, "xdg", ".zshenv"), "export RV_ZSHENV=1\n");
      fs.writeFileSync(path.join(homeC, "xdg", ".zshrc"), 'RV_RC_ZDOTDIR="$ZDOTDIR"\n');
      fs.writeFileSync(path.join(homeC, ".zshrc"), "RV_HOME_RC=1\n");
      const c = run(homeC);
      check("zshenv: a guarded ${ZDOTDIR:-…} bootstrap that sources $ZDOTDIR/.zshenv runs once and picks its own dir",
        JSON.stringify(c.fields) === JSON.stringify(["1", path.join(homeC, "xdg"), "no", ours, "scalar-export", path.join(homeC, "xdg"), binDir]) &&
          !/recursion/.test(c.res.stderr || ""),
        `${c.res.status} ${JSON.stringify(c.fields)} ${(c.res.stderr || "").trim().slice(0, 160)}`);
      // D: a ~/.zshenv that unsets ZDOTDIR: ours comes back EXPORTED, so a
      // nested zsh keeps the integration, and ~/.zshrc runs.
      const homeD = path.join(tmpRoot, "home-d");
      fs.mkdirSync(homeD);
      fs.writeFileSync(path.join(homeD, ".zshenv"), "unset ZDOTDIR\n");
      fs.writeFileSync(path.join(homeD, ".zshrc"), "RV_HOME_RC=1\n");
      const d = run(homeD);
      check("zshenv: a ~/.zshenv that unsets ZDOTDIR leaves ours exported and ~/.zshrc running",
        JSON.stringify(d.fields) === JSON.stringify(["no", "none", "1", ours, "scalar-export", "none", binDir]),
        `${d.res.status} ${JSON.stringify(d.fields)} ${(d.res.stderr || "").trim().slice(0, 160)}`);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

finish("probe-viewer-bin");
