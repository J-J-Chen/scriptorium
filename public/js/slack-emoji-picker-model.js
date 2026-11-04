// @ts-check
import { createCustomEmojiIndex } from "./slack-message-text.js";

const STANDARD_EMOJI_URL = "/vendor/emoji-datasource/emoji.json";
const REACTION_NAME_RE = /^[a-z0-9_+-]+$/i;
const SEARCH_RESULT_LIMIT = 240;

const CATEGORY_BY_SOURCE = Object.freeze({
  "Smileys & Emotion": "smileys",
  "People & Body": "people",
  "Animals & Nature": "nature",
  "Food & Drink": "food",
  Activities: "activities",
  "Travel & Places": "travel",
  Objects: "objects",
  Symbols: "symbols",
  Flags: "flags",
});

export const SLACK_EMOJI_PICKER_CATEGORIES = Object.freeze([
  Object.freeze({ id: "frequent", glyph: "◷", label: "Common reactions" }),
  Object.freeze({ id: "custom", glyph: "◇", label: "Workspace emoji" }),
  Object.freeze({ id: "smileys", glyph: "🙂", label: "Smileys & emotion" }),
  Object.freeze({ id: "people", glyph: "👋", label: "People & body" }),
  Object.freeze({ id: "nature", glyph: "🐻", label: "Animals & nature" }),
  Object.freeze({ id: "food", glyph: "🍕", label: "Food & drink" }),
  Object.freeze({ id: "activities", glyph: "⚽", label: "Activities" }),
  Object.freeze({ id: "travel", glyph: "🚗", label: "Travel & places" }),
  Object.freeze({ id: "objects", glyph: "💡", label: "Objects" }),
  Object.freeze({ id: "symbols", glyph: "❤️", label: "Symbols" }),
  Object.freeze({ id: "flags", glyph: "🏳️", label: "Flags" }),
]);

const FALLBACK_EMOJI = Object.freeze([
  ["eyes", "👀", "smileys"],
  ["+1", "👍", "people"],
  ["heart", "❤️", "symbols"],
  ["white_check_mark", "✅", "symbols"],
  ["tada", "🎉", "activities"],
  ["rocket", "🚀", "travel"],
  ["fire", "🔥", "nature"],
  ["clap", "👏", "people"],
  ["pray", "🙏", "people"],
  ["raised_hands", "🙌", "people"],
  ["muscle", "💪", "people"],
  ["wave", "👋", "people"],
  ["ok_hand", "👌", "people"],
  ["thinking_face", "🤔", "smileys"],
  ["joy", "😂", "smileys"],
  ["smile", "😄", "smileys"],
  ["grin", "😁", "smileys"],
  ["blush", "😊", "smileys"],
  ["wink", "😉", "smileys"],
  ["sob", "😭", "smileys"],
  ["scream", "😱", "smileys"],
  ["shrug", "🤷", "people"],
  ["face_palm", "🤦", "people"],
  ["100", "💯", "symbols"],
  ["star", "⭐", "travel"],
  ["sparkles", "✨", "activities"],
  ["boom", "💥", "nature"],
  ["warning", "⚠️", "symbols"],
  ["x", "❌", "symbols"],
  ["question", "❓", "symbols"],
  ["bulb", "💡", "objects"],
  ["memo", "📝", "objects"],
  ["link", "🔗", "objects"],
  ["bug", "🐛", "nature"],
]);

const FREQUENT_NAMES = new Set(FALLBACK_EMOJI.map(([name]) => name));
const FREQUENT_ORDER_BY_NAME = new Map(
  FALLBACK_EMOJI.map(([name], order) => [name, order]),
);

function normalizeEmojiSearchValue(value) {
  return String(value).trim().toLowerCase().replaceAll("_", " ");
}

function standardEntry(name, glyph, category, keywords = name, order = 0, aliases = []) {
  const primarySearch = normalizeEmojiSearchValue(name);
  const reactionAliases = [...new Set(
    aliases
      .map((alias) => String(alias).trim().toLowerCase())
      .filter((alias) => alias && alias !== name && REACTION_NAME_RE.test(alias)),
  )];
  return Object.freeze({
    name,
    glyph,
    imageUrl: null,
    category,
    custom: false,
    frequent: FREQUENT_NAMES.has(name),
    primarySearch,
    aliases: Object.freeze(reactionAliases),
    aliasSearch: Object.freeze(
      [...new Set(reactionAliases.map(normalizeEmojiSearchValue))]
        .filter((alias) => alias && alias !== primarySearch),
    ),
    keywords: normalizeEmojiSearchValue(`${name} ${keywords}`),
    order,
  });
}

export const FALLBACK_SLACK_EMOJI_ENTRIES = Object.freeze(
  FALLBACK_EMOJI.map(([name, glyph, category], order) =>
    standardEntry(name, glyph, category, name, order)),
);

function emojiFromUnified(value) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*$/i.test(value)
  ) {
    return null;
  }
  const codePoints = value.split("-").map((part) => Number.parseInt(part, 16));
  if (
    !codePoints.length ||
    codePoints.some((point) => !Number.isInteger(point) || point < 0 || point > 0x10ffff)
  ) {
    return null;
  }
  try {
    return String.fromCodePoint(...codePoints);
  } catch {
    return null;
  }
}

function normalizeSlackEmojiCatalog(payload) {
  if (!Array.isArray(payload)) return FALLBACK_SLACK_EMOJI_ENTRIES;
  const entries = [];
  const names = new Set();
  for (const raw of payload) {
    const name =
      typeof raw?.short_name === "string" ? raw.short_name.trim().toLowerCase() : "";
    const category = CATEGORY_BY_SOURCE[raw?.category];
    const glyph = emojiFromUnified(raw?.unified);
    if (!name || !REACTION_NAME_RE.test(name) || !category || !glyph || names.has(name)) {
      continue;
    }
    const aliases = [...new Set([name, ...(Array.isArray(raw.short_names) ? raw.short_names : [])])]
      .filter((alias) => typeof alias === "string" && REACTION_NAME_RE.test(alias));
    names.add(name);
    entries.push(
      standardEntry(
        name,
        glyph,
        category,
        `${aliases.join(" ")} ${raw.name || ""} ${raw.subcategory || ""}`,
        Number.isFinite(Number(raw.sort_order)) ? Number(raw.sort_order) : entries.length,
        aliases,
      ),
    );
  }
  entries.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return entries.length ? Object.freeze(entries) : FALLBACK_SLACK_EMOJI_ENTRIES;
}

let standardCatalogPromise = null;

async function fetchStandardCatalog(fetchImpl) {
  const response = await fetchImpl(STANDARD_EMOJI_URL, {
    headers: { Accept: "application/json" },
  });
  if (!response?.ok) throw new Error(`Emoji catalog request failed (${response?.status || 0})`);
  return normalizeSlackEmojiCatalog(await response.json());
}

export function loadSlackEmojiCatalog(fetchImpl = fetch) {
  if (fetchImpl !== fetch) return fetchStandardCatalog(fetchImpl);
  if (!standardCatalogPromise) {
    standardCatalogPromise = fetchStandardCatalog(fetchImpl).catch((error) => {
      standardCatalogPromise = null;
      throw error;
    });
  }
  return standardCatalogPromise;
}

export function buildSlackEmojiPickerEntries(
  directory,
  standardEntries = FALLBACK_SLACK_EMOJI_ENTRIES,
) {
  const customIndex = createCustomEmojiIndex(directory);
  const entries = [];
  const customNames = new Set();
  for (const raw of Array.isArray(directory?.customEmojis) ? directory.customEmojis : []) {
    const resolved = customIndex.get(raw.name);
    if (!resolved?.url || customNames.has(raw.name)) continue;
    customNames.add(raw.name);
    entries.push(
      Object.freeze({
        name: raw.name,
        glyph: null,
        imageUrl: resolved.url,
        category: "custom",
        custom: true,
        frequent: FREQUENT_NAMES.has(raw.name),
        primarySearch: normalizeEmojiSearchValue(raw.name),
        aliases: Object.freeze([]),
        aliasSearch: Object.freeze(
          raw.aliasFor ? [normalizeEmojiSearchValue(raw.aliasFor)] : [],
        ),
        keywords: normalizeEmojiSearchValue(`${raw.name} ${raw.aliasFor || ""}`),
        order: entries.length,
      }),
    );
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of standardEntries) {
    if (!entry?.name || customNames.has(entry.name)) continue;
    entries.push(entry);
  }
  return Object.freeze(entries);
}

function searchScore(entry, query) {
  const primary = entry.primarySearch || normalizeEmojiSearchValue(entry.name);
  const aliases = Array.isArray(entry.aliasSearch) ? entry.aliasSearch : [];
  if (primary === query) return 0;
  if (aliases.includes(query)) return 1;
  if (primary.startsWith(query)) return 2;
  if (aliases.some((alias) => alias.startsWith(query))) return 3;
  return entry.keywords.includes(query) ? 4 : Number.POSITIVE_INFINITY;
}

export function filterSlackEmojiPickerEntries(
  entries,
  { category = "frequent", query = "", limit = SEARCH_RESULT_LIMIT } = {},
) {
  const normalizedQuery = normalizeEmojiSearchValue(
    String(query)
      .trim()
      .replace(/^:+|:+$/g, ""),
  );
  if (!normalizedQuery) {
    if (category === "frequent") {
      return entries
        .filter((entry) => entry.frequent)
        .sort((a, b) =>
          (FREQUENT_ORDER_BY_NAME.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
          (FREQUENT_ORDER_BY_NAME.get(b.name) ?? Number.MAX_SAFE_INTEGER));
    }
    return entries.filter((entry) => entry.category === category);
  }
  return entries
    .map((entry) => ({ entry, score: searchScore(entry, normalizedQuery) }))
    .filter((result) => Number.isFinite(result.score))
    .sort((a, b) =>
      a.score - b.score ||
      Number(b.entry.custom) - Number(a.entry.custom) ||
      a.entry.order - b.entry.order ||
      a.entry.name.localeCompare(b.entry.name))
    .slice(0, Math.max(1, limit))
    .map((result) => result.entry);
}
