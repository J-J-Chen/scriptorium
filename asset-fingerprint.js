// asset-fingerprint.js — the browser-code fingerprint, served on /api/config as
// `assetVersion`. The Restart button (public/js/core/restart-reload.js) reloads
// the page after a restart only when this value (or another config field)
// differs from the one the page loaded with; otherwise the page is kept and its
// sockets reconnect.
//
// It covers everything the browser loads as code: public/** and shared/** (path,
// size and mtime of every file express.static would serve), each plugin's
// browser half (plugins/<id>/client/**, plugins/<id>/styles.css, and its
// manifest.js, which decides what /api/config.plugins lists; phase 3 3.4) plus
// the version of each vendored package mounted under /vendor (package.json only;
// never a walk of node_modules). A plugin dir, client/ or file that does not
// exist is skipped, never unstable: plugins/ may hold no plugin at all. mtimes rather than content: git rewrites a file it changes, so
// any edit (a revert included) changes the value, and a needless reload is the
// safe mistake. Fail-open: an unreadable entry (a merge renaming files mid-walk,
// EACCES) mixes in a random value, so the version matches nothing and the page
// reloads. Never throws. `salt` (server.js passes SCRIPTORIUM_TEST_ASSET_SALT
// only on a probe instance off the default state dir, 5.9) is mixed in when
// non-empty, so a probe can restart into "new page code" without touching a file.
import fsSync from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

// THE vendored-package table: server.js mounts exactly these, so the
// fingerprint cannot miss one. subdir = the mounted folder inside the package;
// files = the only paths under it the mount serves (plus each one's .map
// sibling, when the package ships it; phase 4 increment 4.34): what the
// browser loads, never the whole package (emoji-datasource is 27 MB).
export const FE_VENDOR_MOUNTS = [
  { mount: "/vendor/marked", pkg: "marked", subdir: "", files: ["marked.min.js"] },
  { mount: "/vendor/dompurify", pkg: "dompurify", subdir: "dist", files: ["purify.min.js"] },
  { mount: "/vendor/emoji-datasource", pkg: "emoji-datasource", subdir: "", files: ["emoji.json"] },
  { mount: "/vendor/xterm", pkg: "@xterm/xterm", subdir: "", files: ["lib/xterm.js", "css/xterm.css"] },
  { mount: "/vendor/xterm-fit", pkg: "@xterm/addon-fit", subdir: "", files: ["lib/addon-fit.js"] },
  { mount: "/vendor/xterm-webgl", pkg: "@xterm/addon-webgl", subdir: "", files: ["lib/addon-webgl.js"] },
  // Imported only by public/js/core/html.js (probe-fe-layering rule (m); 4.31b).
  { mount: "/vendor/lit-html", pkg: "lit-html", subdir: "", files: ["lit-html.js"] },
];

const FE_ASSET_DIRS = ["public", "shared"];
const PLUGINS_DIR = "plugins";
const PLUGIN_ASSET_FILES = ["styles.css", "manifest.js"];
// A bound, not a budget: the real tree is ~90 files.
const MAX_ENTRIES = 20000;

export function computeAssetVersion({
  rootDir,
  dirs = FE_ASSET_DIRS,
  vendorMounts = FE_VENDOR_MOUNTS,
  salt = "",
} = {}) {
  const hash = createHash("sha256");
  if (typeof salt === "string" && salt) hash.update(`s ${salt}\n`);
  let unstable = false;
  let entries = 0;
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  const walk = (absDir, relDir, { optional = false } = {}) => {
    let names;
    try {
      names = fsSync.readdirSync(absDir).sort();
    } catch (error) {
      if (!(optional && missing(error))) unstable = true;
      return;
    }
    for (const name of names) {
      // express.static ignores dotfiles (a Finder .DS_Store is never served).
      if (name.startsWith(".")) continue;
      if (++entries > MAX_ENTRIES) {
        unstable = true;
        return;
      }
      const abs = path.join(absDir, name);
      const rel = `${relDir}/${name}`;
      let stat;
      try {
        stat = fsSync.statSync(abs);
      } catch {
        unstable = true;
        continue;
      }
      if (stat.isDirectory()) walk(abs, rel);
      else if (stat.isFile()) hash.update(`f ${rel} ${stat.size} ${stat.mtimeMs}\n`);
    }
  };
  // plugins/<id>/client/**, then its styles.css and manifest.js, per non-dot
  // dir in name order; plugins/index.js and server/** are not browser code.
  const walkPlugins = () => {
    const root = path.join(rootDir, PLUGINS_DIR);
    let ids;
    try {
      ids = fsSync.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
    } catch (error) {
      if (!missing(error)) unstable = true;
      return;
    }
    for (const id of ids) {
      const rel = `${PLUGINS_DIR}/${id}`;
      walk(path.join(root, id, "client"), `${rel}/client`, { optional: true });
      for (const name of PLUGIN_ASSET_FILES) {
        let stat;
        try {
          stat = fsSync.statSync(path.join(root, id, name));
        } catch (error) {
          if (!missing(error)) unstable = true;
          continue;
        }
        if (stat.isFile()) hash.update(`f ${rel}/${name} ${stat.size} ${stat.mtimeMs}\n`);
      }
    }
  };
  try {
    for (const dir of dirs) walk(path.join(rootDir, dir), dir);
    walkPlugins();
    for (const { pkg } of vendorMounts) {
      try {
        const manifest = path.join(rootDir, "node_modules", pkg, "package.json");
        const { version } = JSON.parse(fsSync.readFileSync(manifest, "utf8"));
        if (typeof version !== "string" || !version) throw new Error("no version");
        hash.update(`v ${pkg} ${version}\n`);
      } catch {
        unstable = true;
      }
    }
  } catch {
    unstable = true;
  }
  if (unstable) hash.update(`unstable ${randomUUID()}\n`);
  // "u" marks a fail-open value in logs and probes; it matches nothing anyway.
  return `${unstable ? "u" : "a"}${hash.digest("hex").slice(0, 24)}`;
}
