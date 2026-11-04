// Unit probe for the shared Slack leaf (slack-common.js). Pure functions, so the
// whole validator/converter set is checkable without a server or a live token.
//
// This pins the ONE canonical shape for each Slack primitive now that the
// notification widget, the message browser and the sibling modules all import
// from here instead of keeping drifted copies: the id/conversation/timestamp
// regexes, the string-safe ts converters, the http(s) URL guard, and the single
// user-token getter with its SLACK_API_TOKEN → SLACK_API_KEY fallback order.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import {
  SLACK_ID_RE,
  SLACK_CONVERSATION_ID_RE,
  SLACK_TS_RE,
  MAX_DISPLAY_MENTIONS,
  isSlackIdShape,
  isSlackConversationId,
  isSlackTimestamp,
  compareSlackTimestamps,
  slackTimestampToMs,
  slackTimestampToIso,
  safeHttpUrl,
  slackProfileLabel,
  slackUserToken,
  SLACK_APP_ID_RE,
  isSlackAppId,
  slackAppIdFromAppToken,
} from "../server/slack-common.js";

// --- the regex set (exported so a consumer can reason about the shape) ---
check(
  "the three regexes are the canonical patterns",
  String(SLACK_ID_RE) === "/^[A-Z0-9]{1,128}$/" &&
    String(SLACK_CONVERSATION_ID_RE) === "/^[A-Z][A-Z0-9]{1,63}$/" &&
    String(SLACK_TS_RE) === "/^\\d{1,16}\\.\\d{1,9}$/",
  `${SLACK_ID_RE} ${SLACK_CONVERSATION_ID_RE} ${SLACK_TS_RE}`,
);

// --- isSlackIdShape: 1–128 uppercase alnum, string-only ---
check(
  "id shape accepts uppercase-alnum ids up to 128 chars",
  isSlackIdShape("C0123ABC") &&
    isSlackIdShape("U9") &&
    isSlackIdShape("A".repeat(128)),
);
check(
  "id shape rejects empty / too-long / lowercase / punctuation / non-string",
  !isSlackIdShape("") &&
    !isSlackIdShape("A".repeat(129)) &&
    !isSlackIdShape("c0123abc") &&
    !isSlackIdShape("C0123/../..") &&
    !isSlackIdShape("C0123:C0456") &&
    !isSlackIdShape(12345) &&
    !isSlackIdShape(null) &&
    !isSlackIdShape(undefined),
);

// --- isSlackConversationId: a leading letter then up to 63 more ---
check(
  "conversation id requires a leading letter",
  isSlackConversationId("C123") &&
    isSlackConversationId("D0ABC") &&
    !isSlackConversationId("1ABC") &&
    !isSlackConversationId("C123/../../etc") &&
    !isSlackConversationId("C" + "9".repeat(64)) &&
    !isSlackConversationId(""),
);

// --- isSlackTimestamp: seconds up to 16 digits, 17+ rejected ---
check(
  "timestamp accepts 10/13/16-digit seconds, rejects 17-digit and malformed",
  isSlackTimestamp("1700000000.000200") &&
    isSlackTimestamp("1700000000123.1") &&
    isSlackTimestamp("1234567890123456.123456789") &&
    !isSlackTimestamp("12345678901234567.1") &&
    !isSlackTimestamp("1700000000") &&
    !isSlackTimestamp("170.5.5") &&
    !isSlackTimestamp("") &&
    !isSlackTimestamp(1700000000.0002),
);
// A 20-digit threadTs is rejected — the ONE validator the /thread route and
// registerSlackThread now share. A looser check let a
// 17–20-digit threadTs be followed-but-never-tracked.
check(
  "timestamp rejects a 20-digit-seconds threadTs (closes the follow gap)",
  !isSlackTimestamp("12345678901234567890.123456") &&
    !isSlackTimestamp("12345678901234567890.12345678901234567890"),
);

// --- compareSlackTimestamps: string ordering, sub-ms preserved ---
check(
  "compare orders by seconds then fraction (string-exact, no float rounding)",
  compareSlackTimestamps("1700000000.000100", "1700000000.000100") === 0 &&
    compareSlackTimestamps("1700000000.000100", "1700000000.000200") < 0 &&
    compareSlackTimestamps("1700000001.000000", "1700000000.999999") > 0 &&
    // more digits in seconds sorts later even if the string is "smaller"
    compareSlackTimestamps("9999999999.0", "10000000000.0") < 0,
);

// --- slackTimestampToMs / toIso ---
check(
  "ts→ms converts a normal timestamp and rejects the unsafe / malformed",
  slackTimestampToMs("1700000000.250") === 1700000000250 &&
    slackTimestampToMs("1700000000.000") === 1700000000000 &&
    slackTimestampToMs("not-a-ts") === null &&
    // a 16-digit seconds field overflows a safe integer once ×1000 → null
    slackTimestampToMs("1234567890123456.1") === null,
);
check(
  "ts→iso yields a valid ISO for a real ts and null otherwise",
  slackTimestampToIso("1700000000.000") === new Date(1700000000000).toISOString() &&
    slackTimestampToIso("nope") === null,
);

// --- safeHttpUrl: http(s) only, trimmed, no control chars, maxChars ---
check(
  "safeHttpUrl accepts clean http(s) URLs",
  safeHttpUrl("https://example.com/a?b=c") === "https://example.com/a?b=c" &&
    safeHttpUrl("http://example.com") === "http://example.com",
);
check(
  "safeHttpUrl rejects non-http, whitespace, control chars, empty, non-string",
  safeHttpUrl("ftp://example.com") === null &&
    safeHttpUrl("javascript:alert(1)") === null &&
    safeHttpUrl("  https://example.com  ") === null &&
    safeHttpUrl("https://example.com/\nx") === null &&
    safeHttpUrl("") === null &&
    safeHttpUrl(null) === null &&
    safeHttpUrl(1234) === null,
);
check(
  "safeHttpUrl honors a caller-supplied maxChars budget",
  safeHttpUrl("https://example.com/aaaa", { maxChars: 10 }) === null &&
    safeHttpUrl("https://a.co", { maxChars: 4096 }) === "https://a.co",
);

// --- slackUserToken: SLACK_API_TOKEN wins, SLACK_API_KEY is the fallback ---
check(
  "user token prefers SLACK_API_TOKEN, falls back to SLACK_API_KEY, else empty",
  slackUserToken({ SLACK_API_TOKEN: "xoxp-a", SLACK_API_KEY: "xoxp-b" }) === "xoxp-a" &&
    slackUserToken({ SLACK_API_KEY: "xoxp-b" }) === "xoxp-b" &&
    slackUserToken({ SLACK_API_TOKEN: "" }) === "" &&
    slackUserToken({}) === "",
);

// --- the shared display cap ---
check("MAX_DISPLAY_MENTIONS is 500", MAX_DISPLAY_MENTIONS === 500);

// --- slackProfileLabel: ONE label order (display -> real -> handle) everywhere ---
check(
  "profile label prefers display name, then real name, then the handle",
  slackProfileLabel({ display_name: "Disp", real_name: "Real", name: "handle" }) === "Disp" &&
    slackProfileLabel({ display_name: "", real_name: "Real", name: "handle" }) === "Real" &&
    slackProfileLabel({ display_name: "  ", real_name: "", name: "handle" }) === "handle" &&
    slackProfileLabel({ display_name: " Padded " }) === "Padded",
);
check(
  "profile label is empty for unnamed, missing or non-string profiles",
  slackProfileLabel(null) === "" && slackProfileLabel("Ada") === "" &&
    slackProfileLabel({}) === "" && slackProfileLabel({ display_name: 7, name: ["x"] }) === "",
);

// --- app ids: the message app_id shape and the app a Socket Mode token names ---
check(
  "app id is A + 2–63 uppercase alnum, string-only",
  String(SLACK_APP_ID_RE) === "/^A[A-Z0-9]{2,63}$/" &&
    isSlackAppId("A0SAMPLEAPP") && !isSlackAppId("U0SAMPLEAPP") && !isSlackAppId("A1") &&
    !isSlackAppId("a0sampleapp") && !isSlackAppId("A".repeat(65)) && !isSlackAppId(null),
);
check(
  "the app id is read off an xapp token's second field; anything else is empty",
  slackAppIdFromAppToken("xapp-1-A0SOCKETAPP-1234567890-abcdef0123") === "A0SOCKETAPP" &&
    slackAppIdFromAppToken("xapp-1-A0SOCKETAPP-") === "" &&
    slackAppIdFromAppToken("xoxp-1-A0SOCKETAPP-1-2") === "" &&
    slackAppIdFromAppToken("xapp-1-U0SOCKETAPP-1-2") === "" &&
    slackAppIdFromAppToken(" xapp-1-A0SOCKETAPP-1-2") === "" &&
    slackAppIdFromAppToken("") === "" && slackAppIdFromAppToken(undefined) === "",
);

finish("probe-slack-common");
