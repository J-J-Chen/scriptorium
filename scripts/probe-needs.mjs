// scripts/probe-needs.mjs — what a probe needs from the machine (phase 5
// increment 5.1). A library, not a probe: scripts/probe-run.mjs checks an
// entry's `needs` (test/probes.json) before it spawns the probe, and probe-lib's
// requireNeeds(list) checks the same list inside the probe, so
// `node scripts/probe-x.mjs` run directly skips cleanly too (exit 77).
//
// The vocabulary is closed: a name outside NEEDS is a manifest error
// (probe-manifest), never a silent pass. unmetNeed() answers null when the
// need is met, else the hint printed after "needs <name>". It never spawns
// anything: a command need is a PATH scan. Each check reads what the probe
// will use: chrome the binary the runner hands a probe as CHROME_PATH
// (chromePath), native the CLI the native probes default to.
// Imports node: builtins only: probe-lib and the runner both load it.
import fs from "node:fs";
import path from "node:path";

export const NEEDS = Object.freeze(["chrome", "macos", "native", "zsh", "sqlite3", "python3", "git", "lsof", "relay-deps"]);

// Exit status of a probe that skipped itself (it prints `SKIP: <reason>`).
export const SKIP_EXIT = 77;

// Google Chrome, then Chromium, system-wide and then in ~/Applications.
const DARWIN_CHROMES = ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium"];
const LINUX_CHROMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
// The native probes' CLI unless one is run with --cli=<path>.
const NATIVE_CLAUDE = "/opt/homebrew/bin/claude";

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function onPath(command, env = process.env) {
  return String(env.PATH || "")
    .split(path.delimiter)
    .some((dir) => dir && executable(path.join(dir, command)));
}

// The Chrome a browser probe should launch: CHROME_PATH when set, else on
// macOS Google Chrome or Chromium in /Applications, then in ~/Applications,
// on Linux the first of LINUX_CHROMES on PATH, else null. probe-lib's
// resolveChrome (launchBrowser) and the runner (the probe's CHROME_PATH) both
// read it.
export function chromePath({ env = process.env, platform = process.platform } = {}) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  if (platform === "darwin") {
    const roots = ["/Applications", ...(env.HOME ? [path.join(env.HOME, "Applications")] : [])];
    return roots.flatMap((root) => DARWIN_CHROMES.map((app) => path.join(root, app))).find(executable) || null;
  }
  for (const name of LINUX_CHROMES) {
    for (const dir of String(env.PATH || "").split(path.delimiter)) {
      if (dir && executable(path.join(dir, name))) return path.join(dir, name);
    }
  }
  return null;
}

// null when met, else the hint ("set CHROME_PATH").
export function unmetNeed(need, { root, env = process.env, platform = process.platform } = {}) {
  switch (need) {
    case "chrome": {
      if (env.CHROME_PATH) return executable(env.CHROME_PATH) ? null : `CHROME_PATH=${env.CHROME_PATH} is not an executable`;
      return chromePath({ env, platform }) ? null : "set CHROME_PATH";
    }
    case "macos":
      return platform === "darwin" ? null : "macOS only";
    case "native":
      // A real agent CLI (and its quota), where the native probes look for it.
      return executable(NATIVE_CLAUDE) ? null : `no ${NATIVE_CLAUDE} (run the probe by name with --cli=<path>)`;
    case "zsh":
    case "sqlite3":
    case "python3":
    case "git":
    case "lsof":
      return onPath(need, env) ? null : `no ${need} on PATH`;
    case "relay-deps":
      return root && executable(path.join(root, "cloudflare/slack-relay/node_modules/.bin/wrangler"))
        ? null
        : "run npm ci in cloudflare/slack-relay";
    default:
      return `unknown need (want one of ${NEEDS.join(", ")})`;
  }
}

// The first unmet need of `needs` as { need, hint }, or null.
export function firstUnmetNeed(needs, options) {
  for (const need of needs || []) {
    const hint = unmetNeed(need, options);
    if (hint) return { need, hint };
  }
  return null;
}
