// filewindow.js — the file-window VIEW: builds the `.document-window` element
// for a picked file and renders its content by category (markdown via marked,
// pdf via a native <iframe>, image via <img>, text/code as <pre>, else a
// download placeholder). Pure view — lifecycle/persistence lives in workspace.js
// and placement in the window manager (layout.renderWindows). Mirrors the
// terminalViews pattern: one entry per file window in the shared fileViews Map.

import { fileViews, layoutSlice } from "./core/state.js";
import { terminalWindowsEl } from "./core/dom.js";
import { escapeHtml } from "./core/util.js";
import { saveStateSoon } from "./core/persistence.js";
// Window-manager actions go up through core/bus.js (window.js handles them):
// this view sits below the window manager and never imports it.
import { emit } from "./core/bus.js";

// FE mirror of the server's fileCategory (server.js) so a file restored from a
// persisted `file` item — where we only have its path — picks the right
// renderer without a round-trip.
const MARKDOWN_EXTS = new Set([".md", ".markdown"]);
const PDF_EXTS = new Set([".pdf"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif"]);
const TEXT_EXTS = new Set([
  ".txt", ".text", ".log", ".json", ".jsonc", ".ndjson", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".css", ".scss", ".less", ".html", ".htm", ".xml",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".sh", ".bash", ".zsh",
  ".fish", ".py", ".rb", ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp",
  ".java", ".kt", ".swift", ".php", ".lua", ".vim", ".sql", ".graphql", ".gql",
  ".env", ".diff", ".patch", ".csv", ".tsv", ".r", ".pl", ".tex", ".rst",
]);

export function fileBasename(absPath) {
  return String(absPath || "").split("/").filter(Boolean).pop() || absPath || "file";
}

function extOf(name) {
  const ext = name.toLowerCase().match(/\.([^.]+)$/);
  if (ext) return `.${ext[1]}`;
  if (name.startsWith(".") && !name.includes(".", 1)) return name.toLowerCase();
  return "";
}

export function fileCategoryForPath(absPath) {
  const name = fileBasename(absPath);
  const ext = extOf(name);
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (PDF_EXTS.has(ext)) return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (TEXT_EXTS.has(ext)) return "text";
  if (!ext) return "text";
  return "binary";
}

function fileContentUrl(absPath, { download = false } = {}) {
  return `/api/files/content?path=${encodeURIComponent(absPath)}${download ? "&download=1" : ""}`;
}

function dirnameAbs(absPath) {
  const parts = absPath.split("/").filter(Boolean);
  parts.pop();
  return "/" + parts.join("/");
}

// Resolve a relative href against an absolute POSIX base dir (macOS), keeping
// the leading "/" for absolute roots.
function resolveAbs(baseDirAbs, href) {
  if (href.startsWith("/")) return href;
  const parts = baseDirAbs.split("/").filter(Boolean);
  for (const part of href.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return "/" + parts.join("/");
}

// Markdown rendered from a picked file resolves relative images/links against
// the file's own directory and routes them through the gated content endpoint
// (/api/files/content, the FILE_ROOTS wall). Relative links to other files open
// as new file windows (data-file-link carries the resolved abs path).
function renderFileMarkdown(markdown, absPath) {
  const baseDir = dirnameAbs(absPath);
  const renderer = new marked.Renderer();
  const defaultImage = renderer.image.bind(renderer);
  const defaultLink = renderer.link.bind(renderer);

  renderer.image = (token) => {
    const href = typeof token === "string" ? token : token.href;
    if (/^(https?:|data:)/i.test(href)) return defaultImage(token);
    const text = typeof token === "string" ? "" : token.text;
    const title = typeof token === "string" ? null : token.title;
    const safeAlt = String(text || "").replace(/"/g, "&quot;");
    const safeTitle = title ? ` title="${String(title).replace(/"/g, "&quot;")}"` : "";
    return `<img src="${fileContentUrl(resolveAbs(baseDir, href))}" alt="${safeAlt}"${safeTitle}>`;
  };

  renderer.link = (token) => {
    const href = typeof token === "string" ? token : token.href;
    if (!href || /^(https?:|mailto:|#)/i.test(href)) return defaultLink(token);
    const resolved = resolveAbs(baseDir, href);
    const text = marked.parseInline(token.text || href);
    return `<a href="#" data-file-link="${encodeURIComponent(resolved)}">${text}</a>`;
  };

  return marked.parse(markdown, { renderer });
}

// Scroll position (of the `.file-window-body` scroll container) kept per file
// window id in `layoutSlice.fileScrollTops` — part of the persisted device-local
// slice (core/persistence.js), so the position survives BOTH workspace switches
// (view disposed + recreated on return) and page reloads. Keyed by the stable
// file-window id (server item id in workspace mode). Zero means at-top — the
// default render — so those entries are dropped rather than stored.
function saveFileScroll(id, top) {
  const rounded = Math.round(Number(top));
  if (rounded > 0) layoutSlice.get().fileScrollTops[id] = rounded;
  else delete layoutSlice.get().fileScrollTops[id];
  saveStateSoon();
}

// Drop a window's persisted position for good — the explicit-close (detach)
// path, where the id never comes back.
export function forgetFileScroll(id) {
  delete layoutSlice.get().fileScrollTops[id];
  saveStateSoon();
}

// Re-apply a saved scroll position onto a freshly-rendered file body. Called
// synchronously right after the content is in the DOM (scrollHeight is final for
// text/markdown), so there's no visible jump-to-top-then-scroll flash. No-op on
// a first-time open or when nothing was saved.
function restoreFileScroll(view) {
  const top = layoutSlice.get().fileScrollTops[view.fileId];
  if (top) view.bodyEl.scrollTop = top;
}

async function loadFileContent(view, fileWindow) {
  const body = view.bodyEl;
  const { path: absPath, category } = fileWindow;
  body.dataset.category = category;

  if (category === "image") {
    body.className = "file-window-body file-window-image";
    body.innerHTML = `<img src="${fileContentUrl(absPath)}" alt="${escapeHtml(fileWindow.name)}">`;
    // The image lays out only once decoded, so restore again on load (its
    // dimensions decide the scrollable height).
    body.querySelector("img")?.addEventListener("load", () => restoreFileScroll(view), { once: true });
    restoreFileScroll(view);
    return;
  }
  if (category === "pdf") {
    body.className = "file-window-body file-window-pdf";
    // The browser's built-in PDF viewer (zoom/search/print) via the gated
    // endpoint — no PDF.js dependency, works offline.
    body.innerHTML = `<iframe class="file-pdf" src="${fileContentUrl(absPath)}" title="${escapeHtml(fileWindow.name)}"></iframe>`;
    return;
  }
  if (category === "binary") {
    renderBinaryPlaceholder(view, fileWindow);
    return;
  }

  // markdown / text: fetch the UTF-8 body.
  body.className = "file-window-body file-window-loading";
  body.textContent = "Loading…";
  try {
    const res = await fetch(fileContentUrl(absPath));
    if (res.status === 422) {
      // mis-categorised binary — fall back to the download placeholder.
      fileWindow.category = "binary";
      renderBinaryPlaceholder(view, fileWindow);
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Unable to open file (${res.status}).`);
    }
    const text = await res.text();
    if (view.disposed) return;
    if (category === "markdown") {
      body.className = "file-window-body markdown-body file-window-markdown";
      body.innerHTML = DOMPurify.sanitize(renderFileMarkdown(text, absPath), {
        ADD_ATTR: ["data-file-link", "data-report-link"],
      });
    } else {
      body.className = "file-window-body file-window-text";
      const pre = document.createElement("pre");
      pre.className = "file-pre";
      pre.textContent = text;
      body.innerHTML = "";
      body.append(pre);
    }
    restoreFileScroll(view);
  } catch (error) {
    if (view.disposed) return;
    body.className = "file-window-body file-window-error";
    body.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

function renderBinaryPlaceholder(view, fileWindow) {
  view.bodyEl.className = "file-window-body file-window-binary";
  view.bodyEl.innerHTML =
    `<div class="file-binary-card">` +
    `<p>${escapeHtml(fileWindow.name)}</p>` +
    `<p class="file-binary-sub">This file can't be previewed.</p>` +
    `<a class="file-binary-download" href="${fileContentUrl(fileWindow.path, { download: true })}" download>Download</a>` +
    `</div>`;
}

export function createFileView(fileWindow) {
  const ref = { type: "file", terminalId: null, fileId: fileWindow.id };

  const wrapper = document.createElement("section");
  wrapper.className = "document-window file-window";
  wrapper.dataset.windowType = "file";
  wrapper.dataset.fileId = fileWindow.id;

  const header = document.createElement("div");
  header.className = "window-header file-window-header";

  const title = document.createElement("div");
  title.className = "window-title file-window-title";
  title.textContent = fileWindow.name;
  title.title = fileWindow.path;

  const controls = document.createElement("div");
  controls.className = "window-controls";

  const swapButton = document.createElement("button");
  swapButton.type = "button";
  swapButton.className = "window-control window-swap";
  swapButton.title = "Swap window position";
  swapButton.setAttribute("aria-label", "Swap window position");
  swapButton.textContent = "⇄";
  swapButton.addEventListener("click", (event) => {
    event.stopPropagation();
    emit("window:promote-or-swap", { ref });
  });

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "window-control window-close";
  closeButton.title = "Close window";
  closeButton.setAttribute("aria-label", "Close window");
  closeButton.textContent = "X";
  closeButton.addEventListener("click", (event) => {
    event.stopPropagation();
    // While popped out, the X restores the window rather than closing it —
    // mirrors the terminal close button (terminals.js). Without this, closing a
    // popped file window fell through to closeWindowRef and destroyed the window
    // instead of just un-popping.
    if (
      layoutSlice.get().poppedWindow?.type === "file" &&
      layoutSlice.get().poppedWindow.fileId === fileWindow.id
    ) {
      emit("window:pop-in");
      return;
    }
    emit("window:close", { ref });
  });

  controls.append(swapButton, closeButton);
  header.append(title, controls);

  const body = document.createElement("div");
  body.className = "file-window-body";
  body.tabIndex = -1;

  wrapper.append(header, body);
  wrapper.addEventListener("mousedown", () => emit("window:activate", { ref, options: { focus: false } }));
  terminalWindowsEl.append(wrapper);

  const view = {
    fileId: fileWindow.id,
    path: fileWindow.path,
    wrapper,
    headerEl: header,
    titleEl: title,
    bodyEl: body,
    swapButton,
    closeButton,
    disposed: false,
  };
  fileViews.set(fileWindow.id, view);
  // Record the position as the user scrolls (debounced into the persisted
  // device-local state) — the dispose-time capture alone can't survive a page
  // refresh, where no dispose ever runs.
  body.addEventListener(
    "scroll",
    () => {
      if (!view.disposed) saveFileScroll(fileWindow.id, body.scrollTop);
    },
    { passive: true },
  );
  loadFileContent(view, fileWindow);
  return view;
}

export function disposeFileView(id) {
  const view = fileViews.get(id);
  if (!view) return;
  view.disposed = true;
  // Remember where the doc was scrolled before we tear the view down (workspace
  // switch / reconcile), so recreating it on return restores the position rather
  // than snapping to the top. See restoreFileScroll.
  if (view.bodyEl) saveFileScroll(id, view.bodyEl.scrollTop);
  try {
    view.wrapper.remove();
  } finally {
    fileViews.delete(id);
  }
}
