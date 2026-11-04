// @ts-check
// Slack file normalization shared by the message service and its authenticated
// preview route. Public message entities deliberately contain no private Slack
// URLs; the server resolves those separately through files.info when a preview
// is actually requested.

import { safeHttpUrl } from "./slack-common.js";

export const SLACK_MESSAGE_MAX_FILES = 10;
export const SLACK_FILE_PREVIEW_TEXT_MAX_CHARS = 2_000;
// Shared by preview-source selection and the HTTP byte relay so an oversized
// original falls back to a Slack thumbnail instead of a 413 after the fetch.
export const SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES = 12 * 1024 * 1024;

const MAX_FILE_INPUTS = 100;
const MAX_NAME_CHARS = 512;
const MAX_TYPE_CHARS = 256;
const MAX_PRETTY_TYPE_CHARS = 256;
const MAX_MODE_CHARS = 64;
const MAX_ALT_TEXT_CHARS = 2_000;
const MAX_URL_CHARS = 4_096;
const MAX_DIMENSION = 100_000;
const FILE_ID_RE = /^F[A-Z0-9]{1,63}$/;
const SAFE_RASTER_MIME_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const PRIVATE_PREVIEW_FIELDS = [
  "thumb_1600",
  "thumb_1280",
  "thumb_1024",
  "thumb_960",
  "thumb_800",
  "thumb_720",
  "thumb_480",
  "thumb_360",
  "thumb_pdf",
  "thumb_video",
  "url_static_preview",
  "thumb_160",
  "thumb_80",
  "thumb_64",
];

export function isSlackFileId(value) {
  return typeof value === "string" && FILE_ID_RE.test(value);
}

// Server routes use the normalized value directly. Do not trim: accepting a
// whitespace-padded id would make validation differ between route and service.
export function normalizeSlackFileId(value) {
  return isSlackFileId(value) ? value : null;
}

function boundedString(value, maxChars, { trim = false } = {}) {
  if (typeof value !== "string") return null;
  const text = (trim ? value.trim() : value).replaceAll("\0", "");
  if (!text) return null;
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function optionalNonNegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function optionalDimension(value) {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_DIMENSION
    ? value
    : null;
}

function isDeletedSlackFile(raw) {
  return Boolean(
    raw?.deleted === true ||
      raw?.is_deleted === true ||
      raw?.is_tombstoned === true ||
      raw?.is_tombstone === true ||
      raw?.tombstone === true ||
      raw?.mode === "tombstone",
  );
}

function isSlackConnectPlaceholder(raw) {
  return raw?.mode === "file_access" || raw?.file_access === "check_file_info";
}

function isExternalSlackFile(raw) {
  return raw?.is_external === true || raw?.mode === "external";
}

function boundedPreviewText(raw, maxChars) {
  const source =
    typeof raw?.preview_plain_text === "string"
      ? raw.preview_plain_text
      : typeof raw?.preview === "string"
        ? raw.preview
        : null;
  const upstreamTruncated = raw?.preview_is_truncated === true;
  if (source == null) {
    return { previewText: null, previewTextTruncated: upstreamTruncated };
  }
  const text = source.replaceAll("\0", "");
  if (text.length <= maxChars) {
    return { previewText: text || null, previewTextTruncated: upstreamTruncated };
  }
  return { previewText: text.slice(0, maxChars), previewTextTruncated: true };
}

function selectSlackFilePrivateOriginalUrl(raw) {
  const mimeType = boundedString(raw.mimetype, MAX_TYPE_CHARS, { trim: true })?.toLowerCase();
  if (!SAFE_RASTER_MIME_TYPES.has(mimeType || "")) return null;
  const size = optionalNonNegativeInteger(raw.size);
  if (size != null && size > SLACK_FILE_ORIGINAL_PREVIEW_MAX_BYTES) return null;
  return safeHttpUrl(raw.url_private, { maxChars: MAX_URL_CHARS });
}

function selectSlackFilePrivateThumbnailUrl(raw) {
  for (const field of PRIVATE_PREVIEW_FIELDS) {
    const url = safeHttpUrl(raw[field], { maxChars: MAX_URL_CHARS });
    if (url) return url;
  }
  return null;
}

// The input here is trusted Slack metadata, never a URL supplied by the local
// browser. External/remote files are intentionally excluded so this helper
// cannot turn the preview endpoint into a general-purpose proxy.
// Safe raster images use Slack's original (`url_private`) so the inline
// preview and the enlarged view stay sharp; Slack's generated thumbs are
// JPEG-recompressed and top out around 1024px. PDF/video and oversized
// originals still use the largest available Slack-generated thumbnail.
export function selectSlackFilePrivatePreviewUrl(raw) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !isSlackFileId(raw.id) ||
    isDeletedSlackFile(raw) ||
    isSlackConnectPlaceholder(raw) ||
    isExternalSlackFile(raw)
  ) {
    return null;
  }
  return selectSlackFilePrivateOriginalUrl(raw) || selectSlackFilePrivateThumbnailUrl(raw);
}

function normalizeSlackFile(raw, maxPreviewTextChars) {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !isSlackFileId(raw.id) ||
    isDeletedSlackFile(raw)
  ) {
    return null;
  }
  const mimeType = boundedString(raw.mimetype, MAX_TYPE_CHARS, { trim: true });
  const preview = boundedPreviewText(raw, maxPreviewTextChars);
  const placeholder = isSlackConnectPlaceholder(raw);
  return {
    id: raw.id,
    name: boundedString(raw.name, MAX_NAME_CHARS),
    title: boundedString(raw.title, MAX_NAME_CHARS),
    mimeType,
    filetype: boundedString(raw.filetype, MAX_TYPE_CHARS, { trim: true }),
    prettyType: boundedString(raw.pretty_type, MAX_PRETTY_TYPE_CHARS),
    sizeBytes: optionalNonNegativeInteger(raw.size),
    mode: boundedString(raw.mode, MAX_MODE_CHARS, { trim: true }),
    isExternal: isExternalSlackFile(raw),
    isImage: Boolean(mimeType?.toLowerCase().startsWith("image/")),
    width: optionalDimension(raw.original_w),
    height: optionalDimension(raw.original_h),
    altText: boundedString(raw.alt_txt, MAX_ALT_TEXT_CHARS),
    ...preview,
    permalink: safeHttpUrl(raw.permalink, { maxChars: MAX_URL_CHARS }),
    // A Slack Connect placeholder is intentionally resolvable: the local
    // preview route can exchange its id through files.info and then either
    // serve the resolved thumbnail or degrade cleanly.
    previewAvailable: placeholder || selectSlackFilePrivatePreviewUrl(raw) != null,
  };
}

function normalizedFileRichness(file) {
  const metadata = [
    file.name,
    file.title,
    file.mimeType,
    file.filetype,
    file.prettyType,
    file.sizeBytes,
    file.width,
    file.height,
    file.altText,
    file.previewText,
    file.permalink,
  ];
  return metadata.filter((value) => value != null).length + (file.previewAvailable ? 2 : 0);
}

export function normalizeSlackMessageFiles(rawFiles, options = {}) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return { files: [], filesTruncated: false };
  }
  const requestedLimit = Number(options.maxFiles);
  const maxFiles = Number.isInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, SLACK_MESSAGE_MAX_FILES)
    : SLACK_MESSAGE_MAX_FILES;
  const requestedPreviewLimit = Number(options.maxPreviewTextChars);
  const maxPreviewTextChars = Number.isInteger(requestedPreviewLimit) && requestedPreviewLimit > 0
    ? Math.min(requestedPreviewLimit, SLACK_FILE_PREVIEW_TEXT_MAX_CHARS)
    : SLACK_FILE_PREVIEW_TEXT_MAX_CHARS;
  const byId = new Map();
  const order = [];
  const scanLimit = Math.min(rawFiles.length, MAX_FILE_INPUTS);
  let filesTruncated = rawFiles.length > scanLimit;

  for (let index = 0; index < scanLimit; index += 1) {
    const file = normalizeSlackFile(rawFiles[index], maxPreviewTextChars);
    if (!file) continue;
    if (byId.has(file.id)) {
      const current = byId.get(file.id);
      // Prefer the richer duplicate while retaining the first occurrence's
      // stable position. A Slack Connect placeholder can precede full metadata.
      if (normalizedFileRichness(file) > normalizedFileRichness(current)) {
        byId.set(file.id, file);
      }
      continue;
    }
    if (order.length >= maxFiles) {
      filesTruncated = true;
      break;
    }
    order.push(file.id);
    byId.set(file.id, file);
  }

  return {
    files: order.map((id) => byId.get(id)),
    filesTruncated,
  };
}
