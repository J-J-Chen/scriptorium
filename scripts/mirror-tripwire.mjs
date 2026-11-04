// scripts/mirror-tripwire.mjs — probe-lazy-seed's A14 source tripwire, as a pure
// scan (phase 4 increment 4.1): it enforces the cross-cutting invariant "read a
// terminal's grid only through host.mirrorForRead". Every server module except
// the mirror owners is scanned (source-globs.mjs's SERVER_GLOBS): a grid read on
// any receiver, or a mirror bound to a local (assignment or destructuring),
// bypasses mirrorForRead and would read an unseeded mirror as a blank grid. The
// owners and the allowed reads are a table (fixtures/mirror-owners.json) that a
// file move rewrites with the file.
import fs from "node:fs";
import path from "node:path";
import { ROOT, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

export const MIRROR_OWNERS = Object.freeze(
  JSON.parse(fs.readFileSync(new URL("./fixtures/mirror-owners.json", import.meta.url), "utf8")),
);
export const SCANNED_GLOBS = SERVER_GLOBS;

export const DIRECT_READ =
  /\.screen\??\.(readViewport|readFrame|snapshot)\(|=\s*[\w$]+\??\.screen\s*;|[{,]\s*screen\s*(?::\s*[\w$]+\s*)?(?:,[^{}]*)?\}\s*=\s*[\w$]+/g;
// The pre-item seeding helpers lazy seeding replaced; none may come back.
const DELETED_NAMES = /\b(mirrorPendingHistory|seedSessionMirrorFromDisk|resolveMirrorPendingHistory)\b/;

export const scannedFiles = ({ cwd = ROOT } = {}) =>
  listFiles(SCANNED_GLOBS, { cwd }).filter((file) => !MIRROR_OWNERS.owners.includes(file));

// Each disallowed direct read as `file: "<match>"`.
export function directReads({ cwd = ROOT } = {}) {
  return scannedFiles({ cwd }).flatMap((file) =>
    [...fs.readFileSync(path.join(cwd, file), "utf8").matchAll(DIRECT_READ)]
      .map((match) => match[0])
      .filter((hit) => !(MIRROR_OWNERS.allowedReads[file] || []).includes(hit))
      .map((hit) => `${file}: ${JSON.stringify(hit)}`),
  );
}

// Server modules (the owners included) that still name a deleted helper.
export function staleHelperFiles({ cwd = ROOT } = {}) {
  return listFiles(SCANNED_GLOBS, { cwd })
    .filter((file) => DELETED_NAMES.test(fs.readFileSync(path.join(cwd, file), "utf8")));
}
