// slack-message-attachments.js — the file/attachment layer: avatar + upload
// caps, local raster previews, the image lightbox (open/close), and the
// per-message file rendering. filePreviewDimensionCache + lightboxSourceEl and
// the SLACK_FILE_* upload/preview constants live here; initSlackAttachments wires
// the lightbox listeners and resetSlackAttachments clears the preview cache.

import { announce } from "./slack-messages-runtime.js";
import { button, lightboxCaptionEl, lightboxCloseEl, imageLightboxEl, lightboxImageEl } from "./slack-messages-dom.js";
import { closeMentionCompletion, renderComposer } from "./slack-composer.js";
import { scheduleAllVisibleSlackReads } from "./slack-read-sync.js";
import { slackMessagesState } from "./slack-messages-state.js";
import { slackAppLinkClick } from "./slack-app-open.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

let lightboxSourceEl = null;

const filePreviewDimensionCache = new Map();

// Decoded-preview dimensions are a per-file render cache, so this Map grows with
// the number of distinct files a long-lived session ever renders. Bound it LRU:
// delete-then-set refreshes a key's insertion order, and we evict the oldest key
// while over the cap so a marathon session cannot leak it unbounded.
const SLACK_PREVIEW_DIMENSION_CACHE_CAP = 500;

function rememberPreviewDimensions(fileId, dimensions) {
  filePreviewDimensionCache.delete(fileId);
  filePreviewDimensionCache.set(fileId, dimensions);
  while (filePreviewDimensionCache.size > SLACK_PREVIEW_DIMENSION_CACHE_CAP) {
    filePreviewDimensionCache.delete(filePreviewDimensionCache.keys().next().value);
  }
}

const SLACK_FILE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

const LOCAL_RASTER_PREVIEW_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const PASTED_IMAGE_EXTENSION_BY_TYPE = new Map([
  ["image/avif", ".avif"],
  ["image/bmp", ".bmp"],
  ["image/gif", ".gif"],
  ["image/heic", ".heic"],
  ["image/heif", ".heif"],
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/svg+xml", ".svg"],
  ["image/tiff", ".tiff"],
  ["image/webp", ".webp"],
]);

function safeSlackFilePermalink(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function slackFilePreviewUrl(file) {
  const id = typeof file?.id === "string" ? file.id.trim() : "";
  const mediaKey = slackMessagesState.status?.mediaKey;
  if (
    file?.previewAvailable !== true ||
    slackMessagesState.status?.capabilities?.files === false ||
    !/^F[A-Z0-9]{1,63}$/.test(id) ||
    typeof mediaKey !== "string" ||
    !mediaKey
  ) {
    return null;
  }
  const query = new URLSearchParams({ key: mediaKey, v: "orig" });
  return `/api/slack/messages/files/${encodeURIComponent(id)}/preview?${query}`;
}

function slackFileDimension(value) {
  return Number.isInteger(value) && value > 0 && value <= 100_000 ? value : null;
}

function setSlackFileAspectRatio(item, preview, width, height) {
  const validWidth = slackFileDimension(width);
  const validHeight = slackFileDimension(height);
  if (!validWidth || !validHeight) return;
  const ratio = `${validWidth} / ${validHeight}`;
  item.style.setProperty("--slack-file-aspect-ratio", ratio);
  preview.style.setProperty("--slack-file-aspect-ratio", ratio);
}

export function closeSlackImagePreview({ restoreFocus = true } = {}) {
  if (!imageLightboxEl || imageLightboxEl.hidden) return;
  const source = lightboxSourceEl;
  lightboxSourceEl = null;
  imageLightboxEl.hidden = true;
  lightboxImageEl.removeAttribute("src");
  lightboxImageEl.alt = "";
  lightboxCaptionEl.textContent = "";
  if (
    restoreFocus &&
    slackMessagesState.open &&
    source?.isConnected &&
    !source.hidden
  ) {
    source.focus({ preventScroll: true });
  }
  if (restoreFocus) scheduleAllVisibleSlackReads({ forceProjection: true });
}

function openSlackImagePreview({ src, alt, name }, source) {
  if (!imageLightboxEl || typeof src !== "string" || !src) return;
  lightboxSourceEl = source || null;
  lightboxImageEl.alt = alt || name || "Slack image";
  lightboxCaptionEl.textContent = name || alt || "Slack image";
  lightboxImageEl.src = src;
  imageLightboxEl.hidden = false;
  lightboxCloseEl.focus({ preventScroll: true });
}

function formatSlackFileSize(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  const bytes = Math.floor(value);
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = bytes / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

function slackFileUploadMaxBytes() {
  const advertised = Number(slackMessagesState.status?.limits?.fileUploadMaxBytes);
  return Number.isInteger(advertised) && advertised > 0
    ? Math.min(advertised, SLACK_FILE_UPLOAD_MAX_BYTES)
    : SLACK_FILE_UPLOAD_MAX_BYTES;
}

export function pendingFileName(file) {
  return typeof file?.name === "string" && file.name ? file.name : "Untitled file";
}

function canPreviewPendingFile(file) {
  return LOCAL_RASTER_PREVIEW_TYPES.has(String(file?.type || "").toLowerCase());
}

export function clearPendingFile(view, { render = true } = {}) {
  if (view.pendingFilePreviewUrl) {
    URL.revokeObjectURL(view.pendingFilePreviewUrl);
  }
  view.pendingFile = null;
  view.pendingFilePreviewUrl = null;
  view.renderedPendingFile = null;
  view.attachmentRemoveEl = null;
  if (view.fileInputEl) view.fileInputEl.value = "";
  if (render && view.attachmentEl) renderComposer(view);
}

function renderPendingFile(view) {
  const host = view.attachmentEl;
  if (!host) return;
  const file = view.pendingFile;
  if (!file) {
    host.hidden = true;
    host.replaceChildren();
    view.renderedPendingFile = null;
    view.attachmentRemoveEl = null;
    return;
  }

  if (view.renderedPendingFile !== file) {
    const displayName = pendingFileName(file);
    host.replaceChildren();
    host.hidden = false;
    host.setAttribute("role", "group");
    host.setAttribute("aria-label", `File ready to send: ${displayName}`);

    const visual = document.createElement("span");
    visual.className = "slack-message-attachment-visual";
    const badge = document.createElement("span");
    badge.className = "slack-message-attachment-badge";
    badge.textContent = "FILE";
    if (view.pendingFilePreviewUrl) {
      const image = document.createElement("img");
      image.src = view.pendingFilePreviewUrl;
      image.alt = "";
      badge.hidden = true;
      image.addEventListener("error", () => {
        image.hidden = true;
        badge.hidden = false;
      }, { once: true });
      visual.append(image, badge);
    } else {
      visual.append(badge);
    }

    const copy = document.createElement("span");
    copy.className = "slack-message-attachment-copy";
    const name = document.createElement("span");
    name.className = "slack-message-attachment-name";
    name.textContent = displayName;
    name.title = displayName;
    const details = document.createElement("span");
    details.className = "slack-message-attachment-details";
    details.textContent = [file.type || "File", formatSlackFileSize(file.size)]
      .filter(Boolean)
      .join(" · ");
    copy.append(name, details);

    const remove = button("×", "slack-message-attachment-remove", `Remove ${displayName}`);
    remove.addEventListener("click", () => {
      const removedName = pendingFileName(view.pendingFile);
      clearPendingFile(view);
      announce(`${removedName} removed`);
      if (
        slackMessagesState.mode === "insert" &&
        slackMessagesState.windows.activeId === view.id
      ) {
        view.composerEl.focus({ preventScroll: true });
      }
    });
    view.attachmentRemoveEl = remove;
    host.append(visual, copy, remove);
    view.renderedPendingFile = file;
  }

  host.hidden = false;
  if (view.attachmentRemoveEl) {
    const pendingWrite = slackMessagesState.pendingConversationWrites.has(
      view.ref.conversationId,
    );
    view.attachmentRemoveEl.disabled = view.posting || pendingWrite;
  }
}

export function selectPendingFile(view, file) {
  if (!file || slackMessagesState.viewsById[view.id] !== view) return false;
  const maxBytes = slackFileUploadMaxBytes();
  if (file.size === 0) {
    const message = "The selected file is empty and cannot be uploaded.";
    messagesCtl.setMutation(view, "failed", message);
    if (view.fileInputEl) view.fileInputEl.value = "";
    return false;
  }
  if (file.size > maxBytes) {
    const limit = formatSlackFileSize(maxBytes);
    messagesCtl.setMutation(view, "failed", `File is too large. The upload limit is ${limit}.`);
    if (view.fileInputEl) view.fileInputEl.value = "";
    return false;
  }

  clearPendingFile(view, { render: false });
  view.pendingFile = file;
  if (canPreviewPendingFile(file)) {
    try {
      view.pendingFilePreviewUrl = URL.createObjectURL(file);
    } catch {
      view.pendingFilePreviewUrl = null;
    }
  }
  renderComposer(view);
  announce(`${pendingFileName(file)} ready to send`);
  return true;
}

function normalizePastedImageFile(file, advertisedType = "") {
  if (!file) return null;
  const fileType = String(file.type || "").trim().toLowerCase();
  const itemType = String(advertisedType || "").trim().toLowerCase();
  const type = fileType.startsWith("image/")
    ? fileType
    : itemType.startsWith("image/")
      ? itemType
      : "";
  if (!type) return null;
  const existingName = typeof file.name === "string" ? file.name.trim() : "";
  if (existingName && fileType === type) return file;
  const extension = PASTED_IMAGE_EXTENSION_BY_TYPE.get(type) || "";
  return new File([file], existingName || `pasted-image-${Date.now()}${extension}`, {
    type,
    lastModified: Number.isFinite(file.lastModified) ? file.lastModified : Date.now(),
  });
}

function pastedImageFile(clipboardData) {
  for (const item of Array.from(clipboardData?.items || [])) {
    const advertisedType = String(item?.type || "").trim().toLowerCase();
    if (item?.kind !== "file" || !advertisedType.startsWith("image/")) continue;
    try {
      const file = normalizePastedImageFile(item.getAsFile?.(), advertisedType);
      if (file) return file;
    } catch {
      // A browser may expose an unreadable clipboard item. Keep looking for a
      // usable image, then leave the paste untouched if there is not one.
    }
  }
  for (const file of Array.from(clipboardData?.files || [])) {
    const image = normalizePastedImageFile(file);
    if (image) return image;
  }
  return null;
}

export function handleSlackImagePaste(view, event) {
  if (
    view.composerEl.readOnly ||
    view.posting ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    return;
  }
  const file = pastedImageFile(event.clipboardData);
  if (!file) return;
  // An image-bearing clipboard often also advertises text/html or a filename.
  // Once the image is accepted as the user's intent, do not insert that fallback
  // text into the optional comment.
  event.preventDefault();
  closeMentionCompletion(view);
  if (slackMessagesState.status?.capabilities?.fileUploads === false) {
    messagesCtl.setMutation(
      view,
      "failed",
      "File uploads require files:write — reinstall the Slack app, then reconnect.",
    );
    return;
  }
  selectPendingFile(view, file);
}

export function openSlackFilePicker(view) {
  if (
    view.posting ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    return;
  }
  messagesCtl.focusWindow(view.id, { insert: true });
  if (slackMessagesState.status?.capabilities?.fileUploads === false) {
    const message =
      "File uploads require files:write — reinstall the Slack app, then reconnect.";
    messagesCtl.setMutation(view, "failed", message);
    return;
  }
  // Clearing the native input lets choosing the same file again emit `change`;
  // canceling the picker still leaves the in-memory pending file untouched.
  view.fileInputEl.value = "";
  view.fileInputEl.click();
}

function slackFileDisplayName(file) {
  for (const value of [file?.title, file?.name]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "Slack file";
}

function slackFileTypeLabel(file) {
  if (typeof file?.prettyType === "string" && file.prettyType.trim()) {
    return file.prettyType.trim();
  }
  if (typeof file?.filetype === "string" && file.filetype.trim()) {
    return file.filetype.trim().toUpperCase();
  }
  if (typeof file?.mimeType === "string" && file.mimeType.trim()) {
    return file.mimeType.trim();
  }
  return file?.mode === "snippet" ? "Snippet" : "File";
}

function slackFileLink(className, permalink, label) {
  const element = document.createElement(permalink ? "a" : "div");
  element.className = className;
  if (permalink) {
    element.href = permalink;
    element.target = "_blank";
    element.rel = "noopener noreferrer";
    element.setAttribute("aria-label", label);
  }
  return element;
}

function renderMessageFile(file) {
  const displayName = slackFileDisplayName(file);
  const permalink = safeSlackFilePermalink(file?.permalink);
  const item = document.createElement("section");
  item.className = `slack-message-file${file?.isImage === true ? " is-image" : ""}`;
  if (typeof file?.id === "string" && file.id) item.dataset.fileId = file.id;

  const previewRequiresFilesScope =
    file?.previewAvailable === true &&
    slackMessagesState.status?.capabilities?.files === false;
  const previewUrl = slackFilePreviewUrl(file);
  if (previewRequiresFilesScope) {
    const fallback = document.createElement("div");
    fallback.className = "slack-message-file-preview-fallback";
    fallback.textContent =
      "Preview requires files:read — reinstall the Slack app, then reconnect.";
    fallback.setAttribute("role", "status");
    item.classList.add("is-preview-unavailable");
    item.append(fallback);
  } else if (previewUrl) {
    const preview = button(
      "",
      "slack-message-file-preview",
      `Enlarge ${displayName}`,
    );
    preview.setAttribute("aria-haspopup", "dialog");
    const image = document.createElement("img");
    image.alt =
      typeof file.altText === "string" && file.altText.trim()
        ? file.altText.trim()
        : displayName;
    image.loading = "lazy";
    image.decoding = "async";
    image.draggable = false;
    const cachedDimensions = filePreviewDimensionCache.get(file?.id);
    const width = slackFileDimension(cachedDimensions?.width) || slackFileDimension(file.width);
    const height =
      slackFileDimension(cachedDimensions?.height) || slackFileDimension(file.height);
    if (width && height) {
      image.width = width;
      image.height = height;
      setSlackFileAspectRatio(item, preview, width, height);
    }
    const fallback = document.createElement("div");
    fallback.className = "slack-message-file-preview-fallback";
    fallback.textContent = "File preview unavailable";
    fallback.hidden = true;
    image.addEventListener(
      "error",
      () => {
        preview.hidden = true;
        fallback.hidden = false;
        item.classList.add("is-preview-unavailable");
      },
      { once: true },
    );
    image.addEventListener(
      "load",
      () => {
        const naturalWidth = slackFileDimension(image.naturalWidth);
        const naturalHeight = slackFileDimension(image.naturalHeight);
        if (!naturalWidth || !naturalHeight) return;
        // Slack may return a thumbnail/PDF/video preview whose decoded shape
        // differs from original_w/original_h (including EXIF-rotated photos).
        // Keep metadata only as the lazy-load reservation, then trust the
        // actual pixels for both layout and the image's intrinsic ratio.
        image.width = naturalWidth;
        image.height = naturalHeight;
        if (typeof file?.id === "string" && file.id) {
          rememberPreviewDimensions(file.id, {
            width: naturalWidth,
            height: naturalHeight,
          });
        }
        setSlackFileAspectRatio(item, preview, naturalWidth, naturalHeight);
      },
      { once: true },
    );
    preview.addEventListener("click", () => {
      openSlackImagePreview(
        { src: previewUrl, alt: image.alt, name: displayName },
        preview,
      );
    });
    image.src = previewUrl;
    preview.append(image);
    item.append(preview, fallback);
  }

  const card = slackFileLink(
    "slack-message-file-card",
    permalink,
    `Open ${displayName} in Slack`,
  );
  const fileId = typeof file?.id === "string" ? file.id : "";
  if (permalink && /^F[A-Z0-9]{2,63}$/.test(fileId)) {
    card.addEventListener("click", (event) => {
      slackAppLinkClick(event, { fileId }, card.href);
    });
  }
  const badge = document.createElement("span");
  badge.className = "slack-message-file-badge";
  badge.setAttribute("aria-hidden", "true");
  badge.textContent = file?.mode === "snippet" ? "<>" : file?.isImage === true ? "IMG" : "FILE";
  const copy = document.createElement("span");
  copy.className = "slack-message-file-copy";
  const name = document.createElement("span");
  name.className = "slack-message-file-name";
  name.textContent = displayName;
  const details = document.createElement("span");
  details.className = "slack-message-file-details";
  const size = formatSlackFileSize(file?.sizeBytes);
  details.textContent = [slackFileTypeLabel(file), size].filter(Boolean).join(" · ");
  copy.append(name, details);
  card.append(badge, copy);
  if (permalink) {
    const outbound = document.createElement("span");
    outbound.className = "slack-message-file-outbound";
    outbound.setAttribute("aria-hidden", "true");
    outbound.textContent = "↗";
    card.append(outbound);
  }
  item.append(card);

  if (typeof file?.previewText === "string" && file.previewText) {
    const snippet = document.createElement("div");
    snippet.className = "slack-message-file-snippet";
    const text = document.createElement("pre");
    text.textContent = file.previewText;
    snippet.append(text);
    if (file.previewTextTruncated === true) {
      const truncated = document.createElement("span");
      truncated.className = "slack-message-file-snippet-truncated";
      truncated.textContent = "Preview truncated";
      snippet.append(truncated);
    }
    item.append(snippet);
  }
  return item;
}

export function renderMessageFiles(message) {
  const files = Array.isArray(message?.files)
    ? message.files.filter((file) => file && typeof file === "object")
    : [];
  if (!files.length && message?.filesTruncated !== true) return null;
  const host = document.createElement("div");
  host.className = "slack-message-files";
  host.setAttribute(
    "aria-label",
    `${files.length} attached ${files.length === 1 ? "file" : "files"}`,
  );
  for (const file of files) host.append(renderMessageFile(file));
  if (message?.filesTruncated === true) {
    const truncated = document.createElement("div");
    truncated.className = "slack-message-files-truncated";
    truncated.textContent = "Some attached files were omitted by the local preview limit.";
    host.append(truncated);
  }
  return host;
}

export function resetSlackAttachments() {
  filePreviewDimensionCache.clear();
}

export function initSlackAttachments() {
  lightboxCloseEl.addEventListener("click", () => closeSlackImagePreview());
  imageLightboxEl.addEventListener("click", (event) => {
    if (event.target === imageLightboxEl) closeSlackImagePreview();
  });
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ renderPendingFile });
