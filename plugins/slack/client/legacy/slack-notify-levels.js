// @ts-check
// Presentation metadata for the per-channel Slack notification levels, shared by
// the surfaces that show them: the top-bar widget's per-card control, its
// "Mute channels…" picker, and the Messages navigation rows.
//
// PRESENTATION ONLY. What a level MEANS — which unread slice earns a card, what
// gets retracted when a level changes — is server-side policy in
// slack-notify-levels.js at the repo root, and must stay there: OS push fires
// server-side with every tab closed, so a frontend that owned this could not
// enforce it, and notification policy in the frontend is exactly the "a dumb FE
// can't drive a destructive upstream write" line the notification design draws.
// The frontend only labels the level and POSTs the user's choice.

export const SLACK_NOTIFY_LEVELS = Object.freeze([
  {
    level: "all",
    short: "All",
    label: "All messages",
    detail: "Every message in the channel",
  },
  {
    level: "mentions-broadcasts",
    short: "Mentions + @channel",
    label: "Mentions + @channel",
    detail: "When you're @-mentioned, or @channel/@here is used",
  },
  {
    level: "mentions",
    short: "Mentions",
    label: "Mentions of me",
    detail: "Only when you're @-mentioned personally",
  },
  {
    level: "muted",
    short: "Muted",
    label: "Nothing (muted)",
    detail: "No notifications, and hidden from Messages",
  },
]);

export const SLACK_NOTIFY_DEFAULT_LEVEL = "all";

function slackNotifyLevelMeta(level) {
  return (
    SLACK_NOTIFY_LEVELS.find((entry) => entry.level === level) || SLACK_NOTIFY_LEVELS[0]
  );
}

/**
 * The control's glyph. Deliberately THREE states, not four: Slack's own sidebar
 * shows default / demoted / muted and never distinguishes mentions from
 * mentions+@channel at a glance either. The exact level is named in the tooltip
 * and checked in the menu, which is where a four-way choice belongs.
 */
export function slackNotifyLevelGlyph(level) {
  if (level === "muted") return "⊘";
  if (level === "mentions" || level === "mentions-broadcasts") return "@";
  return "≡";
}

/** Coarse state for styling: "default" | "demoted" | "muted". */
export function slackNotifyLevelState(level) {
  if (level === "muted") return "muted";
  if (level === "mentions" || level === "mentions-broadcasts") return "demoted";
  return "default";
}

export function slackNotifyLevelTitle(level) {
  return `Notifications: ${slackNotifyLevelMeta(level).label}`;
}

/** The compact name a picker row shows beside its channel. */
export function slackNotifyLevelShortLabel(level) {
  return slackNotifyLevelMeta(level).short;
}
