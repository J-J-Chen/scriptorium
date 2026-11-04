// @ts-check
// The standard emoji catalog by colon name (Slack's and Linear's reaction
// names): moved out of plugins/slack/server/slack-display.js in phase 3
// increment 3.20a, verbatim, so core's Linear reactions keep their glyphs
// whatever the Slack plugin's state. plugin-sdk.js re-exports both functions
// (slack-display.js re-exports them in turn). Reads emoji-datasource once at
// load; no write, spawn or timer.
import { createRequire } from "node:module";

// Slack sends only a colon alias in `message.reactions`. Keep compatibility
// overrides for a few older names, then merge the complete Slack-style Unicode
// catalog below. Message bodies still prefer Slack's authoritative rich_text
// `unicode` value. Unknown names are custom workspace emoji and deliberately
// remain :name: until a workspace-specific catalog is available.
const SLACK_EMOJI_COMPAT = Object.freeze({
  "+1": "👍",
  plus1: "👍",
  thumbsup: "👍",
  "-1": "👎",
  thumbdown: "👎",
  clap: "👏",
  wave: "👋",
  raised_hands: "🙌",
  pray: "🙏",
  muscle: "💪",
  ok_hand: "👌",
  punch: "👊",
  fist: "✊",
  crossed_fingers: "🤞",
  handshake: "🤝",
  writing_hand: "✍️",
  point_up: "☝️",
  point_up_2: "👆",
  point_down: "👇",
  point_left: "👈",
  point_right: "👉",
  eyes: "👀",
  eye: "👁️",
  heart: "❤️",
  orange_heart: "🧡",
  yellow_heart: "💛",
  green_heart: "💚",
  blue_heart: "💙",
  purple_heart: "💜",
  black_heart: "🖤",
  brown_heart: "🤎",
  white_heart: "🤍",
  pink_heart: "🩷",
  broken_heart: "💔",
  sparkling_heart: "💖",
  heartbeat: "💓",
  two_hearts: "💕",
  cupid: "💘",
  gift_heart: "💝",
  white_check_mark: "✅",
  heavy_check_mark: "✔️",
  ballot_box_with_check: "☑️",
  x: "❌",
  heavy_multiplication_x: "✖️",
  heavy_plus_sign: "➕",
  heavy_minus_sign: "➖",
  bangbang: "‼️",
  exclamation: "❗",
  question: "❓",
  warning: "⚠️",
  no_entry: "⛔",
  no_entry_sign: "🚫",
  hundred: "💯",
  "100": "💯",
  fire: "🔥",
  rocket: "🚀",
  tada: "🎉",
  confetti_ball: "🎊",
  sparkles: "✨",
  sparkler: "🎇",
  fireworks: "🎆",
  star: "⭐",
  star2: "🌟",
  boom: "💥",
  collision: "💥",
  bulb: "💡",
  zap: "⚡",
  rotating_light: "🚨",
  bell: "🔔",
  memo: "📝",
  pushpin: "📌",
  paperclip: "📎",
  link: "🔗",
  calendar: "📆",
  checkered_flag: "🏁",
  trophy: "🏆",
  medal: "🏅",
  first_place_medal: "🥇",
  gem: "💎",
  crown: "👑",
  gift: "🎁",
  balloon: "🎈",
  coffee: "☕",
  beer: "🍺",
  beers: "🍻",
  champagne: "🍾",
  cake: "🍰",
  pizza: "🍕",
  smile: "😄",
  smiley: "😃",
  grinning: "😀",
  grin: "😁",
  joy: "😂",
  laughing: "😆",
  satisfied: "😆",
  sweat_smile: "😅",
  rolling_on_the_floor_laughing: "🤣",
  wink: "😉",
  blush: "😊",
  slightly_smiling_face: "🙂",
  upside_down_face: "🙃",
  heart_eyes: "😍",
  smiling_face_with_3_hearts: "🥰",
  kissing_heart: "😘",
  yum: "😋",
  stuck_out_tongue: "😛",
  sunglasses: "😎",
  nerd_face: "🤓",
  face_with_cowboy_hat: "🤠",
  cowboy_hat_face: "🤠",
  partying_face: "🥳",
  star_struck: "🤩",
  monocle_face: "🧐",
  thinking_face: "🤔",
  saluting_face: "🫡",
  face_holding_back_tears: "🥹",
  neutral_face: "😐",
  expressionless: "😑",
  unamused: "😒",
  rolling_eyes: "🙄",
  grimacing: "😬",
  relieved: "😌",
  pensive: "😔",
  confused: "😕",
  disappointed: "😞",
  worried: "😟",
  cry: "😢",
  sob: "😭",
  angry: "😠",
  rage: "😡",
  scream: "😱",
  fearful: "😨",
  weary: "😩",
  tired_face: "😫",
  flushed: "😳",
  cold_sweat: "😰",
  sweat: "😓",
  dizzy_face: "😵",
  woozy_face: "🥴",
  mask: "😷",
  sick: "🤢",
  skull: "💀",
  ghost: "👻",
  poop: "💩",
  robot_face: "🤖",
  alien: "👽",
  zzz: "💤",
  goat: "🐐",
  eagle: "🦅",
  dog: "🐶",
  cat: "🐱",
  unicorn_face: "🦄",
  ship: "🚢",
  airplane: "✈️",
  military_helmet: "🪖",
  gun: "🔫",
  us: "🇺🇸",
  ca: "🇨🇦",
  de: "🇩🇪",
  it: "🇮🇹",
  gb: "🇬🇧",
  uk: "🇬🇧",
  pk: "🇵🇰",
});

const require = createRequire(import.meta.url);
const slackEmojiData = require("emoji-datasource/emoji.json");
const SLACK_SKIN_TONE_NAMES = Object.freeze({
  "1F3FB": "skin-tone-2",
  "1F3FC": "skin-tone-3",
  "1F3FD": "skin-tone-4",
  "1F3FE": "skin-tone-5",
  "1F3FF": "skin-tone-6",
});

// emoji-datasource is generated from iamcal/emoji-data, whose `short_names`
// are the established colon-syntax names used by Slack and similar clients.
// Precompute both the base glyphs and the catalog's authoritative RGI skin-tone
// sequences once at module load. The small compatibility map above retains a
// handful of aliases found in older persisted Slack data.
const STANDARD_SLACK_EMOJI = (() => {
  const result = Object.assign(Object.create(null), SLACK_EMOJI_COMPAT);
  for (const raw of Array.isArray(slackEmojiData) ? slackEmojiData : []) {
    const emoji = slackUnicodeToEmoji(raw?.unified);
    const names = [...new Set([raw?.short_name, ...(raw?.short_names || [])])]
      .filter((name) => typeof name === "string" && name);
    if (!emoji || !names.length) continue;
    for (const name of names) result[name] = emoji;
    for (const [modifier, variation] of Object.entries(raw?.skin_variations || {})) {
      const tone = SLACK_SKIN_TONE_NAMES[modifier];
      const tonedEmoji = slackUnicodeToEmoji(variation?.unified);
      if (!tone || !tonedEmoji) continue;
      for (const name of names) result[`${name}::${tone}`] = tonedEmoji;
    }
  }
  return Object.freeze(result);
})();

export function slackEmojiForName(value) {
  if (typeof value !== "string" || !value) return null;
  return STANDARD_SLACK_EMOJI[value] ||
    STANDARD_SLACK_EMOJI[value.replace(/-/g, "_")] ||
    null;
}

export function slackUnicodeToEmoji(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{2,6}(?:-[0-9a-f]{2,6})*$/i.test(value)) {
    return null;
  }
  try {
    const points = value.split("-").map((part) => Number.parseInt(part, 16));
    if (points.some((point) => point < 0 || point > 0x10ffff)) return null;
    return String.fromCodePoint(...points);
  } catch {
    return null;
  }
}
