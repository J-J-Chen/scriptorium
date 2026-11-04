// File-picker endpoint probe: /api/files/list (level + fuzzy + hidden + the
// allowed-roots wall + parentAllowed) and /api/files/content (markdown/text/
// image/pdf/binary categorisation, NUL-sniff, dir/404/403, download). Boots an
// isolated server with REPORT_VIEWER_FILE_ROOTS pinned to a throwaway fixture
// tree so the wall is deterministic; the live :3777 server is never touched.
// The file sandbox (assertFilePathAllowed): a relative path is 400, a symlink
// out of the roots and the private files (a fixture HOME's ~/.ssh, project
// dotenv files, claude-logins credentials) are 403, a symlinked root still
// lists; and the headers: nosniff everywhere, an SVG inline only as an image
// and sandboxed, a PDF framed by the app only, a binary always an attachment.
// Every refusal is the HTTP envelope {ok: false, code, error} (4.5b; the 422
// keeps its category).
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, tmpDir } from "./probe-lib.mjs";

const base = (port) => `http://127.0.0.1:${port}`;

// A minimal valid 1x1 PNG and a minimal PDF (header is enough for the type test).
const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
const SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>void 0</script></svg>\n';

function setup(root) {
  fsSync.writeFileSync(path.join(root, "a.md"), "# Title\n\nhello world\n");
  fsSync.mkdirSync(path.join(root, "sub"));
  fsSync.writeFileSync(path.join(root, "sub", "note.txt"), "plain text body\n");
  fsSync.writeFileSync(path.join(root, "sub", "data.json"), '{"k":1}\n');
  fsSync.writeFileSync(path.join(root, "img.png"), PNG_BYTES);
  fsSync.mkdirSync(path.join(root, ".generated"));
  fsSync.writeFileSync(path.join(root, ".generated", "attachment.png"), PNG_BYTES);
  fsSync.writeFileSync(path.join(root, "doc.pdf"), PDF_BYTES);
  fsSync.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 2, 0, 3, 255]));
  // extensionless => categorised text, but has a NUL => content must 422.
  fsSync.writeFileSync(path.join(root, "weird"), Buffer.from("ab\x00cd", "binary"));
  fsSync.writeFileSync(path.join(root, ".hidden"), "secret\n");
  fsSync.mkdirSync(path.join(root, "node_modules"));
  fsSync.writeFileSync(path.join(root, "node_modules", "skip.js"), "module.exports={}\n");
  fsSync.writeFileSync(path.join(root, "pic.svg"), SVG_TEXT);
  // Sparse, one byte past the server's 5 MiB text cap: 413 before any read.
  fsSync.writeFileSync(path.join(root, "big.txt"), "");
  fsSync.truncateSync(path.join(root, "big.txt"), 5 * 1024 * 1024 + 1);
}

// The sandbox fixture, beside `root` under one reaped base: a fixture HOME (a
// root, and the server's $HOME) with private files and symlinks out of the
// roots, a symlinked root, and a non-root dir the links point into.
function setupSandbox(base) {
  const home = path.join(base, "home");
  const outside = path.join(base, "outside");
  const realRoot = path.join(base, "real-root");
  const linkedRoot = path.join(base, "linked-root");
  for (const dir of [home, outside, realRoot, path.join(home, ".ssh"), path.join(home, "proj")]) {
    fsSync.mkdirSync(dir, { recursive: true });
  }
  fsSync.writeFileSync(path.join(outside, "secret.txt"), "outside the roots\n");
  fsSync.writeFileSync(path.join(home, ".ssh", "id_fixture"), "not a real key\n");
  fsSync.writeFileSync(path.join(home, ".netrc"), "machine example.invalid\n");
  fsSync.symlinkSync(path.join(outside, "secret.txt"), path.join(home, "link-out.txt"));
  fsSync.symlinkSync(outside, path.join(home, "link-out-dir"));
  for (const name of [".env", ".env.local", ".env.production.local", ".env.example", ".env.template", "notes.txt"]) {
    fsSync.writeFileSync(path.join(home, "proj", name), `${name}\n`);
  }
  fsSync.writeFileSync(path.join(realRoot, "r.txt"), "through a symlinked root\n");
  fsSync.symlinkSync(realRoot, linkedRoot);
  return { home, outside, linkedRoot };
}

async function getJson(port, route) {
  const res = await fetch(`${base(port)}${route}`);
  return { status: res.status, json: await res.json().catch(() => null) };
}
async function getRaw(port, route, headers = {}) {
  const res = await fetch(`${base(port)}${route}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    type: res.headers.get("content-type") || "",
    disp: res.headers.get("content-disposition") || "",
    csp: res.headers.get("content-security-policy") || "",
    nosniff: res.headers.get("x-content-type-options") === "nosniff",
    buf,
  };
}
const q = (p) => encodeURIComponent(p);
// A refusal answers exactly this envelope (src/server/http/route.js).
const isRefusal = (res, status, code, error, extras = {}) =>
  res.status === status && JSON.stringify(res.json) === JSON.stringify({ ok: false, code, error, ...extras });
const contentUrl = (p) => `/api/files/content?path=${q(p)}`;

const fixtureBase = tmpDir("files", { reap: true });
const root = path.join(fixtureBase, "root");
fsSync.mkdirSync(root);
setup(root);
const { home, outside, linkedRoot } = setupSandbox(fixtureBase);
const roots = [root, home, linkedRoot].join(":");
// HOME is the fixture's: the private-file list is built from the server's $HOME.
const harness = await bootProbeServer({ env: { REPORT_VIEWER_FILE_ROOTS: roots, HOME: home } });
const { port } = harness;
try {
  // --- /api/files/list (level) ------------------------------------------------
  const lvl = await getJson(port, `/api/files/list?path=${q(root)}`);
  const names = (lvl.json?.entries || []).map((e) => e.name);
  const byName = new Map((lvl.json?.entries || []).map((e) => [e.name, e]));
  check("list: 200", lvl.status === 200, `status ${lvl.status}`);
  check("list: a.md is markdown file", byName.get("a.md")?.type === "file" && byName.get("a.md")?.category === "markdown");
  check("list: sub is dir", byName.get("sub")?.type === "dir");
  check("list: img.png is image", byName.get("img.png")?.category === "image");
  check("list: doc.pdf is pdf", byName.get("doc.pdf")?.category === "pdf");
  check("list: dirs sort before files", names.indexOf("node_modules") < names.indexOf("a.md") && names.indexOf("sub") < names.indexOf("a.md"));
  check("list: dotfiles hidden by default", !names.includes(".hidden"));
  check("list: node_modules shown at level (only fuzzy ignores it)", names.includes("node_modules"));
  check("list: parentAllowed=false at root (parent outside wall)", lvl.json?.parentAllowed === false);
  check("list: entry paths are absolute", byName.get("a.md")?.path === path.join(root, "a.md"));

  // --- /api/files/list hidden + file-resolves-to-parent + subdir -------------
  const hid = await getJson(port, `/api/files/list?path=${q(root)}&hidden=1`);
  check("list hidden=1: .hidden present", (hid.json?.entries || []).some((e) => e.name === ".hidden"));

  const onFile = await getJson(port, `/api/files/list?path=${q(path.join(root, "a.md"))}`);
  check("list: a file resolves to its parent dir", onFile.json?.path === root && (onFile.json?.entries || []).some((e) => e.name === "a.md"));

  const sub = await getJson(port, `/api/files/list?path=${q(path.join(root, "sub"))}`);
  check("list sub: note.txt + data.json present", (sub.json?.entries || []).map((e) => e.name).sort().join(",") === "data.json,note.txt");
  check("list sub: parentAllowed=true", sub.json?.parentAllowed === true);

  // --- /api/files/list (fuzzy) ------------------------------------------------
  const fz = await getJson(port, `/api/files/list?path=${q(root)}&fuzzy=1`);
  const rels = (fz.json?.entries || []).map((e) => e.rel);
  check("fuzzy: recursive rels include sub/note.txt", rels.includes("sub/note.txt"));
  check("fuzzy: files only (no dirs)", (fz.json?.entries || []).every((e) => e.type === "file"));
  check("fuzzy: node_modules excluded", !rels.some((r) => r.startsWith("node_modules/")));
  check("fuzzy: dotfiles excluded", !rels.includes(".hidden"));

  // --- wall (403) on list --------------------------------------------------
  const outsideDir = os.tmpdir(); // ancestor of the fixture root, NOT in FILE_ROOTS
  const listOut = await getJson(port, `/api/files/list?path=${q(outsideDir)}`);
  check("list: path outside FILE_ROOTS -> 403 forbidden", isRefusal(listOut, 403, "forbidden", "Path outside allowed roots"),
    JSON.stringify(listOut));
  const listMissing = await getJson(port, `/api/files/list?path=${q(path.join(root, "nope-dir"))}`);
  check("list: a missing path -> 404 path_not_found", isRefusal(listMissing, 404, "path_not_found", "Path not found."),
    JSON.stringify(listMissing));

  // --- /api/files/content ----------------------------------------------------
  const md = await getRaw(port, `/api/files/content?path=${q(path.join(root, "a.md"))}`);
  check("content md: text/markdown + body", md.status === 200 && md.type.includes("markdown") && md.buf.toString().includes("# Title"));

  const txt = await getRaw(port, `/api/files/content?path=${q(path.join(root, "sub", "note.txt"))}`);
  check("content txt: text/plain + body", txt.status === 200 && txt.type.includes("text/plain") && txt.buf.toString().includes("plain text body"));

  const png = await getRaw(port, `/api/files/content?path=${q(path.join(root, "img.png"))}`);
  check("content png: image/png bytes", png.status === 200 && png.type.includes("image/png") && png.buf.equals(PNG_BYTES));

  // The file picker can deliberately reveal dot-directories (for example
  // ~/.codex/generated_images). The content endpoint must serve an image once
  // its path is inside the allowed root; Express otherwise returns a misleading
  // 404 before it reaches the browser's <img>.
  const dotDirPng = await getRaw(port, `/api/files/content?path=${q(path.join(root, ".generated", "attachment.png"))}`);
  check("content png inside dot-directory: image bytes", dotDirPng.status === 200 && dotDirPng.type.includes("image/png") && dotDirPng.buf.equals(PNG_BYTES));

  const pdf = await getRaw(port, `/api/files/content?path=${q(path.join(root, "doc.pdf"))}`);
  check("content pdf: application/pdf", pdf.status === 200 && pdf.type.includes("application/pdf"));

  const weird = await getJson(port, `/api/files/content?path=${q(path.join(root, "weird"))}`);
  check("content weird: NUL-sniff -> 422 binary_file, category binary",
    isRefusal(weird, 422, "binary_file", "Binary file.", { category: "binary" }), JSON.stringify(weird));

  const big = await getJson(port, contentUrl(path.join(root, "big.txt")));
  check("content: text past the cap -> 413 file_too_large",
    isRefusal(big, 413, "file_too_large", "File too large to display as text."), JSON.stringify(big));

  const dat = await getRaw(port, `/api/files/content?path=${q(path.join(root, "bin.dat"))}`);
  check("content .dat: octet-stream 200", dat.status === 200 && dat.type.includes("application/octet-stream"));

  const dl = await getRaw(port, `/api/files/content?path=${q(path.join(root, "bin.dat"))}&download=1`);
  check("content download=1: Content-Disposition attachment", dl.disp.includes("attachment"));

  const dir = await getJson(port, `/api/files/content?path=${q(path.join(root, "sub"))}`);
  check("content dir -> 400 path_is_directory", isRefusal(dir, 400, "path_is_directory", "Path is a directory."), JSON.stringify(dir));

  const missing = await getJson(port, `/api/files/content?path=${q(path.join(root, "nope.md"))}`);
  check("content missing -> 404 file_not_found", isRefusal(missing, 404, "file_not_found", "File not found."), JSON.stringify(missing));

  const out = await getJson(port, `/api/files/content?path=${q(path.join(outsideDir, "x"))}`);
  check("content outside FILE_ROOTS -> 403", out.status === 403);

  // no-store on both
  const ns = await fetch(`${base(port)}/api/files/content?path=${q(path.join(root, "a.md"))}`);
  check("content: Cache-Control no-store", (ns.headers.get("cache-control") || "").includes("no-store"));

  // --- the sandbox: absolute paths, symlinks, private files -------------------
  const rel = await getJson(port, `/api/files/content?path=${q("a.md")}`);
  check("content: a relative path -> 400 invalid_request", isRefusal(rel, 400, "invalid_request", "Path must be absolute."),
    JSON.stringify(rel));
  const relList = await getJson(port, `/api/files/list?path=${q(".")}`);
  check("list: a relative path -> 400", relList.status === 400, `status ${relList.status}`);
  const linkOut = await getJson(port, contentUrl(path.join(home, "link-out.txt")));
  check("content: a symlink under $HOME pointing outside the roots -> 403", linkOut.status === 403, `status ${linkOut.status}`);
  const linkOutDir = await getJson(port, `/api/files/list?path=${q(path.join(home, "link-out-dir"))}`);
  const throughDir = await getJson(port, contentUrl(path.join(home, "link-out-dir", "secret.txt")));
  check("a symlinked dir out of the roots: list and content -> 403", linkOutDir.status === 403 && throughDir.status === 403,
    `list ${linkOutDir.status} content ${throughDir.status}`);
  const linkedList = await getJson(port, `/api/files/list?path=${q(linkedRoot)}`);
  const linkedFile = await getRaw(port, contentUrl(path.join(linkedRoot, "r.txt")));
  check("a symlinked root still lists and reads (paths stay lexical)",
    linkedList.status === 200 && linkedList.json?.path === linkedRoot
      && (linkedList.json?.entries || []).some((e) => e.name === "r.txt" && e.path === path.join(linkedRoot, "r.txt"))
      && linkedFile.status === 200 && linkedFile.buf.toString().includes("symlinked root"),
    `list ${linkedList.status} file ${linkedFile.status}`);
  const ssh = await getJson(port, contentUrl(path.join(home, ".ssh", "id_fixture")));
  const sshList = await getJson(port, `/api/files/list?path=${q(path.join(home, ".ssh"))}`);
  const netrc = await getJson(port, contentUrl(path.join(home, ".netrc")));
  check("~/.ssh/x (fixture HOME) -> 403 'This file is private.'", ssh.status === 403 && ssh.json?.error === "This file is private.",
    JSON.stringify(ssh));
  check("listing ~/.ssh and reading ~/.netrc -> 403", sshList.status === 403 && netrc.status === 403, `list ${sshList.status} netrc ${netrc.status}`);
  for (const name of [".env", ".env.local", ".env.production.local"]) {
    const res = await getJson(port, contentUrl(path.join(home, "proj", name)));
    check(`project dotenv ${name} -> 403`, res.status === 403, `status ${res.status}`);
  }
  for (const name of [".env.example", ".env.template", "notes.txt"]) {
    const res = await getRaw(port, contentUrl(path.join(home, "proj", name)));
    check(`${name} beside them -> 200`, res.status === 200 && res.buf.toString() === `${name}\n`, `status ${res.status}`);
  }
  const missingPrivate = await getJson(port, contentUrl(path.join(home, ".ssh", "not-yet")));
  check("a missing path under a private dir is still 403 (checked before the stat)", missingPrivate.status === 403,
    `status ${missingPrivate.status}`);

  // --- headers ----------------------------------------------------------------
  const svgUrl = contentUrl(path.join(root, "pic.svg"));
  const svgDoc = await getRaw(port, svgUrl, { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" });
  check("an SVG opened as a document comes back as an attachment, sandboxed",
    svgDoc.status === 200 && /^attachment;/.test(svgDoc.disp) && /\bsandbox\b/.test(svgDoc.csp), `${svgDoc.status} disp=${svgDoc.disp} csp=${svgDoc.csp}`);
  const svgBare = await getRaw(port, svgUrl);
  check("an SVG with no Sec-Fetch-Dest is an attachment too", /^attachment;/.test(svgBare.disp), svgBare.disp);
  const svgImg = await getRaw(port, svgUrl, { "sec-fetch-dest": "image", "sec-fetch-site": "same-origin" });
  check("an SVG fetched as an image is inline, with the sandbox CSP",
    svgImg.status === 200 && svgImg.type.includes("image/svg+xml") && !svgImg.disp
      && svgImg.csp === "sandbox; default-src 'none'; style-src 'unsafe-inline'" && svgImg.buf.toString() === SVG_TEXT,
    `${svgImg.status} disp=${svgImg.disp} csp=${svgImg.csp}`);
  const pdfHdr = await getRaw(port, contentUrl(path.join(root, "doc.pdf")), { "sec-fetch-dest": "iframe" });
  check("a PDF carries frame-ancestors 'self' and no sandbox", pdfHdr.csp === "frame-ancestors 'self'", pdfHdr.csp);
  const datHdr = await getRaw(port, contentUrl(path.join(root, "bin.dat")));
  check("a binary file is always an attachment, sandboxed", /^attachment;/.test(datHdr.disp) && /\bsandbox\b/.test(datHdr.csp),
    `disp=${datHdr.disp} csp=${datHdr.csp}`);
  const mdHdr = await getRaw(port, contentUrl(path.join(root, "a.md")));
  check("markdown/text keep their type and carry the sandbox CSP",
    mdHdr.type.includes("text/markdown") && mdHdr.csp === "sandbox; default-src 'none'" && txt.type.includes("text/plain"), mdHdr.csp);
  const sshHdr = await getRaw(port, contentUrl(path.join(home, ".ssh", "id_fixture")));
  const listHdr = await getRaw(port, `/api/files/list?path=${q(root)}`);
  check("nosniff on every one of these (svg, pdf, binary, markdown, a 403, a listing)",
    [svgDoc, svgImg, pdfHdr, datHdr, mdHdr, sshHdr, listHdr].every((r) => r.nosniff));
  const oddName = path.join(root, "ünïcode \"q\".dat");
  fsSync.writeFileSync(oddName, Buffer.from([0, 1]));
  const odd = await getRaw(port, contentUrl(oddName));
  check("a non-ASCII, quoted file name still downloads (RFC 5987 filename*)",
    odd.status === 200 && odd.disp.includes("filename*=UTF-8''%C3%BCn%C3%AFcode%20%22q%22.dat"), `${odd.status} ${odd.disp}`);

  // --- claude-logins and the state dir ----------------------------------------
  // The state dir is the harness's own, known only after boot: add it as a root.
  const loginDir = path.join(harness.stateDir, "claude-logins", "1-fixture");
  const memoryMd = path.join(loginDir, "projects", "p", "memory", "MEMORY.md");
  fsSync.mkdirSync(path.dirname(memoryMd), { recursive: true });
  fsSync.mkdirSync(path.join(loginDir, "backups"), { recursive: true });
  fsSync.writeFileSync(memoryMd, "# Memory Index\n");
  fsSync.writeFileSync(path.join(loginDir, ".claude.json"), "{}\n");
  fsSync.writeFileSync(path.join(loginDir, ".credentials.json"), "{}\n");
  fsSync.writeFileSync(path.join(loginDir, "backups", "b.json"), "{}\n");
  fsSync.mkdirSync(path.join(harness.stateDir, "transcripts"), { recursive: true });
  fsSync.writeFileSync(path.join(harness.stateDir, "transcripts", "t.log"), "x\n");
  fsSync.writeFileSync(path.join(harness.stateDir, "probe.env.local"), "X=1\n");
  // Raw state-file copies (state-files.js, phase 2 increment 2.1): pre-migration
  // backups and quarantined `.corrupt-<ts>` files, at the top and nested.
  fsSync.mkdirSync(path.join(harness.stateDir, "backups"), { recursive: true });
  fsSync.writeFileSync(path.join(harness.stateDir, "backups", "workspaces.json.v0.2026-01-01T00-00-00-000Z"), "{}\n");
  fsSync.writeFileSync(path.join(harness.stateDir, "notifications.json.corrupt-1700000000000"), "{\n");
  fsSync.writeFileSync(path.join(loginDir, "projects", "p", "x.json.corrupt-1700000000000"), "{\n");
  fsSync.writeFileSync(path.join(harness.stateDir, "backups-notes.txt"), "not a backup\n");
  await harness.restart({ REPORT_VIEWER_FILE_ROOTS: `${roots}:${harness.stateDir}` });
  const memory = await getRaw(port, contentUrl(memoryMd));
  check("claude-logins/1-x/projects/p/memory/MEMORY.md -> 200", memory.status === 200 && memory.buf.toString().includes("Memory Index"),
    `status ${memory.status}`);
  for (const rel of [".claude.json", ".credentials.json", "backups/b.json"]) {
    const res = await getJson(port, contentUrl(path.join(loginDir, rel)));
    check(`claude-logins/1-x/${rel} -> 403`, res.status === 403, `status ${res.status}`);
  }
  const transcript = await getJson(port, contentUrl(path.join(harness.stateDir, "transcripts", "t.log")));
  const stateEnv = await getJson(port, contentUrl(path.join(harness.stateDir, "probe.env.local")));
  check("STATE_DIR transcripts/ and a *.env.local there -> 403", transcript.status === 403 && stateEnv.status === 403,
    `transcript ${transcript.status} env ${stateEnv.status}`);
  const backup = await getJson(port, contentUrl(path.join(harness.stateDir, "backups", "workspaces.json.v0.2026-01-01T00-00-00-000Z")));
  const backupList = await getJson(port, `/api/files/list?path=${q(path.join(harness.stateDir, "backups"))}`);
  check("STATE_DIR backups/ (a file and the listing) -> 403 'This file is private.'",
    backup.status === 403 && backup.json?.error === "This file is private." && backupList.status === 403,
    `file ${backup.status} list ${backupList.status}`);
  const quarantined = await getJson(port, contentUrl(path.join(harness.stateDir, "notifications.json.corrupt-1700000000000")));
  const nestedQuarantined = await getJson(port, contentUrl(path.join(loginDir, "projects", "p", "x.json.corrupt-1700000000000")));
  check("a STATE_DIR *.corrupt-* file, top-level or nested -> 403",
    quarantined.status === 403 && quarantined.json?.error === "This file is private." && nestedQuarantined.status === 403,
    `top ${quarantined.status} nested ${nestedQuarantined.status}`);
  const lookalike = await getRaw(port, contentUrl(path.join(harness.stateDir, "backups-notes.txt")));
  check("a STATE_DIR file merely named like backups/ stays readable (control)", lookalike.status === 200,
    `status ${lookalike.status}`);
  const outsideStill = await getJson(port, contentUrl(path.join(outside, "secret.txt")));
  check("the non-root dir stays outside after the restart", outsideStill.status === 403, `status ${outsideStill.status}`);
} finally {
  await harness.shutdown();
  fsSync.rmSync(fixtureBase, { recursive: true, force: true });
}

finish("probe-files");
