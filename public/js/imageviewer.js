// imageviewer.js — full-size previews for images inside file windows. The
// direct image renderer deliberately fits files to their pane; a click opens
// the original-size-aware lightbox without bypassing the gated content URL.

import { imageLightboxEl, lightboxImageEl } from "./core/dom.js";

let returnFocus = null;

function hasActiveTextSelection() {
  const selection = window.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && selection.toString());
}

export function isImageLightboxOpen() {
  return Boolean(imageLightboxEl && !imageLightboxEl.hidden);
}

function openImageLightbox(image) {
  if (!imageLightboxEl || !lightboxImageEl || !image?.src) return;
  if (!isImageLightboxOpen()) returnFocus = document.activeElement;
  lightboxImageEl.src = image.currentSrc || image.src;
  lightboxImageEl.alt = image.alt || "";
  imageLightboxEl.hidden = false;
  imageLightboxEl.setAttribute("aria-hidden", "false");
  imageLightboxEl.focus({ preventScroll: true });
}

export function closeImageLightbox() {
  if (!isImageLightboxOpen()) return false;
  imageLightboxEl.hidden = true;
  imageLightboxEl.setAttribute("aria-hidden", "true");
  lightboxImageEl.removeAttribute("src");
  const focusTarget = returnFocus;
  returnFocus = null;
  if (focusTarget?.isConnected && typeof focusTarget.focus === "function") {
    focusTarget.focus({ preventScroll: true });
  }
  return true;
}

export function initImageViewer() {
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element) || hasActiveTextSelection()) return;
    const image = event.target.closest(".file-window-markdown img, .file-window-image img");
    if (!image) return;
    event.preventDefault();
    openImageLightbox(image);
  });

  // A lightbox is deliberately transient, unlike a popped-out window: click
  // anywhere in it (or press Escape) to return to the file window.
  imageLightboxEl?.addEventListener("click", closeImageLightbox);
}
