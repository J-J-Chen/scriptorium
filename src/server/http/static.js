// @ts-check
// The static mounts' caching (phase 4 increment 4.34). public/, /shared, the
// plugins' browser halves (/plugins/<id>/…) and the vendored packages answer
// `Cache-Control: no-cache` with express.static's ETag and Last-Modified: the
// browser revalidates on a normal load or reload, so a merged change is live on
// the next reload exactly as under the old no-store, but an unchanged file
// answers 304. A history or restored-tab load reuses the cache without asking,
// so index.html's inline script reloads it (navigation type back_forward).
// Not `immutable`: a vendor URL carries no version, so after an npm install an
// immutable copy would be stale, and a revalidation over loopback costs nothing.
// send() emits these headers before its freshness check, so a 304 carries them
// too (the app shell's API token cookie and CSP included).
//
// A vendored package is mounted narrowly: only the files its FE_VENDOR_MOUNTS
// row lists (asset-fingerprint.js), plus each one's `.map` sibling when the
// package ships it. Any other path under the mount answers 404.
// Imports express only (layering rule S3: npm, http/, core/ and shared/).
import express from "express";

export const STATIC_CACHE_CONTROL = "no-cache";

export function revalidateHeaders(res) {
  res.setHeader("Cache-Control", STATIC_CACHE_CONTROL);
}

export function staticNotFound(res) {
  res.status(404).set("Cache-Control", "no-store").type("text/plain").send("Not found");
}

// The paths (relative to the mount, as req.path sees them) a row allows.
export function vendorAllowedPaths(files) {
  return new Set(files.flatMap((file) => [`/${file}`, `/${file}.map`]));
}

export function vendorStatic({ root, files }) {
  const allowed = vendorAllowedPaths(files);
  const serve = express.static(root, {
    index: false, redirect: false, dotfiles: "ignore", setHeaders: revalidateHeaders,
  });
  return (req, res) => {
    if (!allowed.has(req.path)) {
      staticNotFound(res);
      return;
    }
    // express.static falls through on a missing file (an absent .map) or a
    // method other than GET/HEAD: both are a 404 here too.
    serve(req, res, () => staticNotFound(res));
  };
}
