// DOM-free regression probe for WAKE's "when" parser (shared/wake-when.js):
// the durations (m/h/d/w/months, decimals, combos, spaces), the MM/DD[/YYYY]
// and ISO YYYY-MM-DD dates the sleep / wait-until / park-until input accepts,
// the configurable day start the bare `d` rounds to (phase 1 1.7: dayStartHour
// 0/4/7, the module default 4) and the whenHint() that names it. Last, a static
// scan over the FE (public/js/**, plugins/*/client/**): every parseWhen( call
// passes (x, Date.now(), whenOptions()), every whenHint( call passes
// whenOptions().dayStartHour, and nothing names the retired WHEN_HINT. Pure —
// no server.
import fs from "node:fs";
import path from "node:path";
import * as acorn from "acorn";
import * as wakeWhen from "../shared/wake-when.js";
import { parseWhen, whenHint, WHEN_PLACEHOLDER } from "../shared/wake-when.js";
import { check, finish } from "./probe-lib.mjs";
import { ROOT, listFiles } from "./source-globs.mjs";

process.env.PROBE_QUIET ??= "1";

const MIN = 60e3;
const HOUR = 3600e3;
const DAY = 24 * HOUR;

// A fixed, DST-quiet reference instant: Mon 2026-07-27 10:30 local.
const NOW = new Date(2026, 6, 27, 10, 30, 0, 0).getTime();

function at(input, now = NOW, options = undefined) {
  const r = parseWhen(input, now, options);
  return r.ok ? r.at : null;
}

function delta(input, now = NOW) {
  const a = at(input, now);
  return a == null ? null : a - now;
}

function okKind(input, now = NOW) {
  const r = parseWhen(input, now);
  return r.ok ? r.kind : `ERR:${r.error}`;
}

// --- single units ----------------------------------------------------------
check("5m = 5 minutes (NOT months)", delta("5m") === 5 * MIN, String(delta("5m")));
check("90m", delta("90m") === 90 * MIN);
check("min/mins/minute/minutes alias", [
  delta("5min"),
  delta("5mins"),
  delta("5minute"),
  delta("5minutes"),
].every((d) => d === 5 * MIN));
check("2h", delta("2h") === 2 * HOUR);
check("h/hr/hrs/hour/hours alias", [delta("2hr"), delta("2hrs"), delta("2hour"), delta("2hours")].every((d) => d === 2 * HOUR));
check("4d rounds down to 04:00 (day boundary, not 96h)", at("4d") === new Date(2026, 6, 31, 4, 0).getTime(), String(new Date(at("4d"))));
check("day/days alias is the EXACT 24h multiple", [delta("4day"), delta("4days")].every((d) => d === 4 * DAY));
check("5w", delta("5w") === 35 * DAY);
check("w/wk/wks/week/weeks alias", [delta("5wk"), delta("5wks"), delta("5week"), delta("5weeks")].every((d) => d === 35 * DAY));
check("case-insensitive (4D, 2H, 3W)", at("4D") === at("4d") && delta("2H") === 2 * HOUR && delta("3W") === 21 * DAY);

// --- `d` is a DAY BOUNDARY at 04:00, `day`/`days` is exactly 24h -------------
// "1d" = tomorrow at 4 (the request); a day BEGINS at 04:00, so the small hours
// still belong to the day before and round down to the 04:00 already passed.
check("1d = tomorrow 04:00", at("1d") === new Date(2026, 6, 28, 4, 0).getTime(), String(new Date(at("1d"))));
check("2d = the day after tomorrow 04:00", at("2d") === new Date(2026, 6, 29, 4, 0).getTime());
check("1d !== 1day", at("1d") !== at("1day") && at("1day") === NOW + DAY);
check("3d !== 3days", at("3d") !== at("3days"));
{
  const before4 = new Date(2026, 6, 27, 2, 15, 0, 0).getTime(); // Mon 02:15 — still Sunday's day
  check("1d before 04:00 lands on the 04:00 that starts the day in progress", at("1d", before4) === new Date(2026, 6, 27, 4, 0).getTime(), String(new Date(at("1d", before4))));
  check("2d before 04:00", at("2d", before4) === new Date(2026, 6, 28, 4, 0).getTime());
  const at4 = new Date(2026, 6, 27, 4, 0, 0, 0).getTime(); // exactly the boundary = a new day
  check("1d at exactly 04:00 is the NEXT 04:00 (a full day)", at("1d", at4) === new Date(2026, 6, 28, 4, 0).getTime());
  const late = new Date(2026, 6, 27, 23, 59, 0, 0).getTime();
  check("1d late at night is still the next 04:00", at("1d", late) === new Date(2026, 6, 28, 4, 0).getTime());
}
// Whatever the hour, "1d" is a future 04:00 — the store only accepts a future date.
for (let h = 0; h < 24; h += 1) {
  const t = new Date(2026, 6, 27, h, 37, 0, 0).getTime();
  const r = parseWhen("1d", t);
  check(`1d at ${h}:37 is a future 04:00`, r.ok && r.at > t && new Date(r.at).getHours() === 4, JSON.stringify(r));
}
check("1w2d rounds the day part down to 04:00", at("1w2d") === new Date(2026, 7, 5, 4, 0).getTime(), String(new Date(at("1w2d"))));
check("1d1h = tomorrow 05:00 (the remainder rides on the boundary)", at("1d1h") === new Date(2026, 6, 28, 5, 0).getTime(), String(new Date(at("1d1h"))));
check("1d30m = tomorrow 04:30", at("1d30m") === new Date(2026, 6, 28, 4, 30).getTime());
check("1.5d = tomorrow 04:00 + 12h", at("1.5d") === new Date(2026, 6, 28, 16, 0).getTime(), String(new Date(at("1.5d"))));
check("1day1h keeps the exact 24h + 1h", delta("1day1h") === DAY + HOUR);

// --- months are CALENDAR months --------------------------------------------
check("1months = same day-of-month next month", at("1months") === new Date(2026, 7, 27, 10, 30).getTime(), String(new Date(at("1months"))));
check("mo/mon/mos/month alias", [at("1mo"), at("1mon"), at("1mos"), at("1month")].every((a) => a === at("1months")));
check("3months crosses the year boundary correctly", at("6months") === new Date(2027, 0, 27, 10, 30).getTime());
{
  // Jan 31 + 1 month CLAMPS to Feb 28 (a bare setMonth would roll to Mar 3).
  const jan31 = new Date(2027, 0, 31, 9, 0, 0, 0).getTime();
  check("Jan 31 + 1mo clamps to Feb 28", at("1mo", jan31) === new Date(2027, 1, 28, 9, 0).getTime(), String(new Date(at("1mo", jan31))));
}
check("months !== 30d shorthand for a 31-day month", at("1mo") - NOW === 31 * DAY, String((at("1mo") - NOW) / DAY));

// --- decimals ---------------------------------------------------------------
check("1.5h", delta("1.5h") === 90 * MIN);
check("0.5d has no whole day boundary to land on and stays an exact 12h", delta("0.5d") === 12 * HOUR);
check(".5h (leading dot)", delta(".5h") === 30 * MIN);
check("2.5w", delta("2.5w") === 17.5 * DAY);
check("1.5mo = 1 calendar month + 15d", at("1.5mo") === new Date(2026, 7, 27, 10, 30).getTime() + 15 * DAY);
check("0.25m rounds to a whole ms", Number.isInteger(at("0.25m")) && delta("0.25m") === 15e3);

// --- combos + spaces --------------------------------------------------------
check(
  // +1 calendar month (Aug 27 10:30) -> 3 day boundaries out = Aug 30 04:00 -> +1h5m
  "1months3d1h5m",
  at("1months3d1h5m") === new Date(2026, 7, 30, 5, 5).getTime(),
  String(new Date(at("1months3d1h5m"))),
);
check("spaces are decoration", at("1months 3d 1h 5m") === at("1months3d1h5m"));
check("leading/trailing space", at("  2h  ") === at("2h"));
check("1months3days1h5m keeps the exact 24h days", at("1months3days1h5m") === new Date(2026, 7, 30, 11, 35).getTime(), String(new Date(at("1months3days1h5m"))));
check("1w2days", delta("1w2days") === 9 * DAY);
check("mixed order 5m1h", delta("5m1h") === 65 * MIN);
check("repeated unit accumulates (1h1h)", delta("1h1h") === 2 * HOUR);
check("repeated day boundary accumulates (1d1d = 2d)", at("1d1d") === at("2d"));
check("combo with a decimal (1days1.5h)", delta("1days1.5h") === DAY + 90 * MIN);
check("combo with a decimal (1d1.5h) = tomorrow 05:30", at("1d1.5h") === new Date(2026, 6, 28, 5, 30).getTime());

// --- duration rejections ----------------------------------------------------
const bad = ["", "   ", "abc", "10", "5x", "1hh", "h", "1mont", "5m3", "-2h", "1h;rm", "1.h"];
for (const input of bad) {
  const r = parseWhen(input, NOW);
  check(`rejects ${JSON.stringify(input)}`, r.ok === false && typeof r.error === "string" && r.error.length > 0, JSON.stringify(r));
}
check("rejects zero (0m)", parseWhen("0m", NOW).ok === false);
check("rejects zero combo (0h0m)", parseWhen("0h0m", NOW).ok === false);
check("null/undefined are a friendly prompt", parseWhen(null, NOW).ok === false && parseWhen(undefined, NOW).ok === false);
check("the error names the input and the hint", parseWhen("5x", NOW).error.includes("5x") && parseWhen("5x", NOW).error.includes(whenHint()));

// --- dates ------------------------------------------------------------------
check("MM/DD later this year -> that day 00:00", at("8/14") === new Date(2026, 7, 14, 0, 0, 0, 0).getTime(), String(new Date(at("8/14"))));
check("MM/DD kind is date", okKind("8/14") === "date");
check("zero-padded MM/DD", at("08/14") === at("8/14"));
check("MM/DD already past this year rolls to next year", at("7/26") === new Date(2027, 6, 26, 0, 0, 0, 0).getTime(), String(new Date(at("7/26"))));
check("MM/DD tomorrow", at("7/28") === new Date(2026, 6, 28, 0, 0, 0, 0).getTime());
check("MM/DD/YYYY", at("8/14/2027") === new Date(2027, 7, 14, 0, 0, 0, 0).getTime());
check("MM/DD/YY (2-digit year)", at("8/14/27") === new Date(2027, 7, 14, 0, 0, 0, 0).getTime());
check("spaces around a date", at(" 8 / 14 ") === at("8/14"));
check("Feb 29 with a bare date finds the next leap year", at("2/29") === new Date(2028, 1, 29, 0, 0, 0, 0).getTime(), String(new Date(at("2/29"))));
check("Dec 31 of this year still resolves", at("12/31") === new Date(2026, 11, 31, 0, 0, 0, 0).getTime());
check("a date crossing into next year keeps 00:00 local", new Date(at("1/2")).getHours() === 0);

// TODAY is refused rather than silently rolled 12 months forward.
{
  const r = parseWhen("7/27", NOW);
  check("today's bare date is refused", r.ok === false && r.error.includes("today"), JSON.stringify(r));
  const explicit = parseWhen("7/27/2026", NOW);
  check("today's explicit date is refused", explicit.ok === false && explicit.error.includes("today"), JSON.stringify(explicit));
}
{
  const r = parseWhen("7/26/2026", NOW);
  check("an explicit past date is refused", r.ok === false && r.error.includes("past"), JSON.stringify(r));
}
for (const input of ["13/1", "2/30", "0/5", "5/0", "2/29/2027", "8/14/2027/1", "8-14", "8/", "/14", "8/14/abc"]) {
  const r = parseWhen(input, NOW);
  check(`rejects date ${JSON.stringify(input)}`, r.ok === false && typeof r.error === "string", JSON.stringify(r));
}

// --- the day start is an option (1.7): dayStartHour 0-23, the module default 4 --
{
  const opt = (h) => ({ dayStartHour: h });
  check("dayStartHour 4 is the module default", ["1d", "2d", "1w2d", "1d1h", "1.5d"].every((input) => at(input, NOW, opt(4)) === at(input)));
  check("an empty options object is the default", at("1d", NOW, {}) === at("1d"));
  {
    const before4 = new Date(2026, 6, 27, 2, 15, 0, 0).getTime();
    check("dayStartHour 4 before 04:00 rolls back to the day in progress", at("1d", before4, opt(4)) === new Date(2026, 6, 27, 4, 0).getTime());
  }
  // Midnight: no hour belongs to the day before, so there is never a rollback.
  check("dayStartHour 0: 1d = tomorrow 00:00", at("1d", NOW, opt(0)) === new Date(2026, 6, 28, 0, 0).getTime(), String(new Date(at("1d", NOW, opt(0)))));
  check("dayStartHour 0: 2d = the day after tomorrow 00:00", at("2d", NOW, opt(0)) === new Date(2026, 6, 29, 0, 0).getTime());
  check("dayStartHour 0: 1d1h = tomorrow 01:00", at("1d1h", NOW, opt(0)) === new Date(2026, 6, 28, 1, 0).getTime());
  {
    const early = new Date(2026, 6, 27, 0, 30, 0, 0).getTime();
    check("dayStartHour 0: 1d at 00:30 is tomorrow 00:00 (no rollback)", at("1d", early, opt(0)) === new Date(2026, 6, 28, 0, 0).getTime(), String(new Date(at("1d", early, opt(0)))));
    const midnight = new Date(2026, 6, 27, 0, 0, 0, 0).getTime();
    check("dayStartHour 0: 1d at exactly 00:00 is the NEXT midnight", at("1d", midnight, opt(0)) === new Date(2026, 6, 28, 0, 0).getTime());
    const late = new Date(2026, 6, 27, 23, 59, 0, 0).getTime();
    check("dayStartHour 0: 1d at 23:59 is the midnight a minute away", at("1d", late, opt(0)) === new Date(2026, 6, 28, 0, 0).getTime());
  }
  // 07:00: the hours before it belong to the day before, the same rule as 04:00.
  check("dayStartHour 7: 1d = tomorrow 07:00", at("1d", NOW, opt(7)) === new Date(2026, 6, 28, 7, 0).getTime(), String(new Date(at("1d", NOW, opt(7)))));
  check("dayStartHour 7: 1w2d rounds the day part to 07:00", at("1w2d", NOW, opt(7)) === new Date(2026, 7, 5, 7, 0).getTime());
  check("dayStartHour 7: 1d30m = tomorrow 07:30", at("1d30m", NOW, opt(7)) === new Date(2026, 6, 28, 7, 30).getTime());
  check("dayStartHour 7: 1day stays the exact 24h", at("1day", NOW, opt(7)) === NOW + DAY);
  {
    const before7 = new Date(2026, 6, 27, 6, 15, 0, 0).getTime(); // Mon 06:15 — still Sunday's day
    check("dayStartHour 7: 1d at 06:15 rolls back to the 07:00 that starts the day in progress", at("1d", before7, opt(7)) === new Date(2026, 6, 27, 7, 0).getTime(), String(new Date(at("1d", before7, opt(7)))));
    check("dayStartHour 7: 2d at 06:15 = tomorrow 07:00", at("2d", before7, opt(7)) === new Date(2026, 6, 28, 7, 0).getTime());
    const after4 = new Date(2026, 6, 27, 4, 30, 0, 0).getTime(); // past the module default, before 07:00
    check("dayStartHour 7: 1d at 04:30 still rolls back (the option, not the default 4, decides)", at("1d", after4, opt(7)) === new Date(2026, 6, 27, 7, 0).getTime()
      && at("1d", after4) === new Date(2026, 6, 28, 4, 0).getTime());
    const at7 = new Date(2026, 6, 27, 7, 0, 0, 0).getTime();
    check("dayStartHour 7: 1d at exactly 07:00 is the NEXT 07:00", at("1d", at7, opt(7)) === new Date(2026, 6, 28, 7, 0).getTime());
  }
  {
    const evening = new Date(2026, 6, 27, 22, 0, 0, 0).getTime();
    check("dayStartHour 23: 1d at 22:00 lands on 23:00 tonight (still the day before)", at("1d", evening, opt(23)) === new Date(2026, 6, 27, 23, 0).getTime(), String(new Date(at("1d", evening, opt(23)))));
  }
  for (const h of [0, 7, 23]) {
    for (let hour = 0; hour < 24; hour += 1) {
      const t = new Date(2026, 6, 27, hour, 37, 0, 0).getTime();
      const r = parseWhen("1d", t, opt(h));
      check(`dayStartHour ${h}: 1d at ${hour}:37 is a future ${h}:00`, r.ok && r.at > t && new Date(r.at).getHours() === h && new Date(r.at).getMinutes() === 0, JSON.stringify(r));
    }
  }
  for (const bad of [24, -1, 4.5, null, "7", Number.NaN]) {
    check(`dayStartHour ${JSON.stringify(bad)} reads as the default 4`, at("1d", NOW, opt(bad)) === at("1d") && parseWhen("5x", NOW, opt(bad)).error.includes(whenHint(4)));
  }
  {
    // US DST starts 2027-03-14 (spring forward at 02:00): midnight still exists.
    const beforeSpring = new Date(2027, 2, 13, 9, 0, 0, 0).getTime();
    check("dayStartHour 0: 1d across a DST change lands on the next midnight", at("1d", beforeSpring, opt(0)) === new Date(2027, 2, 14, 0, 0, 0, 0).getTime());
  }
}

// --- whenHint(dayStartHour): the hint names the hour and both date shapes ----
check("whenHint(0) says midnight", whenHint(0).includes("4d (midnight)"), whenHint(0));
check("whenHint(4) says 4am", whenHint(4).includes("4d (4am)"), whenHint(4));
check("whenHint(7) says 7am", whenHint(7).includes("4d (7am)"), whenHint(7));
check("whenHint(12) says noon", whenHint(12).includes("4d (noon)"), whenHint(12));
check("whenHint(13) says 1pm", whenHint(13).includes("4d (1pm)"), whenHint(13));
check("whenHint(23) says 11pm", whenHint(23).includes("4d (11pm)"), whenHint(23));
check("whenHint() is whenHint(4)", whenHint() === whenHint(4));
check("whenHint of an invalid hour is whenHint(4)", [24, -1, 4.5, null, "7"].every((h) => whenHint(h) === whenHint(4)));
check("the hint names the US and the ISO date", whenHint(0).includes("8/14 · 2027-08-14"), whenHint(0));
{
  // Every example the hint offers is one the parser takes (the parenthetical aside).
  const examples = whenHint(4).replace(/^try /, "").split(" · ").map((piece) => piece.replace(/\s*\(.*\)$/, ""));
  const refused = examples.filter((example) => !parseWhen(example, NOW).ok);
  check("every example in the hint parses", examples.length >= 8 && refused.length === 0, refused.join(", "));
}
check("WHEN_HINT is gone (whenHint(h) replaced it)", !Object.hasOwn(wakeWhen, "WHEN_HINT"));
check("a duration error carries the hint of the given day start",
  parseWhen("5x", NOW, { dayStartHour: 0 }).error.includes(whenHint(0)) && !parseWhen("5x", NOW, { dayStartHour: 0 }).error.includes(whenHint(4)),
  parseWhen("5x", NOW, { dayStartHour: 0 }).error);
check("a date error carries the hint of the given day start", parseWhen("8/14/abc", NOW, { dayStartHour: 13 }).error.includes(whenHint(13)), parseWhen("8/14/abc", NOW, { dayStartHour: 13 }).error);
check("an unreadable ISO-ish date carries the hint", parseWhen("27-08-14", NOW, { dayStartHour: 7 }).error.includes(whenHint(7)), parseWhen("27-08-14", NOW, { dayStartHour: 7 }).error);

// --- ISO dates (YYYY-MM-DD) -----------------------------------------------------
check("ISO YYYY-MM-DD -> that day 00:00", at("2027-08-14") === new Date(2027, 7, 14, 0, 0, 0, 0).getTime(), String(new Date(at("2027-08-14"))));
check("ISO kind is date", okKind("2027-08-14") === "date");
check("ISO equals the US full date", at("2027-08-14") === at("8/14/2027"));
check("ISO later this year", at("2026-08-14") === new Date(2026, 7, 14, 0, 0, 0, 0).getTime());
check("ISO tomorrow", at("2026-07-28") === new Date(2026, 6, 28, 0, 0, 0, 0).getTime());
check("ISO with a one-digit month and day", at("2027-8-4") === new Date(2027, 7, 4, 0, 0, 0, 0).getTime());
check("spaces around an ISO date", at(" 2027 - 08 - 14 ") === at("2027-08-14"));
check("ISO leap day of a leap year", at("2028-02-29") === new Date(2028, 1, 29, 0, 0, 0, 0).getTime());
check("an ISO date ignores the day start (00:00 whatever the hour)", at("2027-08-14", NOW, { dayStartHour: 7 }) === at("2027-08-14"));
{
  const r = parseWhen("2027-02-30", NOW);
  check("ISO 2027-02-30 is refused as not a real date", r.ok === false && r.error.includes("isn't a real date"), JSON.stringify(r));
  const past = parseWhen("2026-07-26", NOW);
  check("a past ISO date is refused", past.ok === false && past.error.includes("past"), JSON.stringify(past));
  const today = parseWhen("2026-07-27", NOW);
  check("today's ISO date is refused", today.ok === false && today.error.includes("today"), JSON.stringify(today));
  const longPast = parseWhen("1999-08-14", NOW);
  check("a long-past ISO date is refused", longPast.ok === false && longPast.error.includes("past"), JSON.stringify(longPast));
}
for (const input of ["2027-02-29", "2027-13-01", "2027-00-10", "2027-08-00", "2027-08-32", "27-08-14", "2027-08", "2027-08-14-01", "2027/08/14", "2027-08-14T09:00", "20270814", "-2027-08-14"]) {
  const r = parseWhen(input, NOW);
  check(`rejects ISO-ish ${JSON.stringify(input)}`, r.ok === false && typeof r.error === "string" && r.error.length > 0, JSON.stringify(r));
}

// --- the store's contract: always a finite FUTURE instant -------------------
for (const input of ["1m", "45m", "1.5h", "4d", "5w", "3months", "1months3d1h5m", "8/14", "8/14/2027", "2/29", "2027-08-14"]) {
  const r = parseWhen(input, NOW);
  check(`${input} yields a finite future ts`, r.ok && Number.isFinite(r.at) && Number.isInteger(r.at) && r.at > NOW, JSON.stringify(r));
}
check("hint + placeholder are non-empty strings", typeof whenHint() === "string" && whenHint().length > 0 && typeof WHEN_PLACEHOLDER === "string" && WHEN_PLACEHOLDER.length > 0);
check("parseWhen defaults `now` to the clock", parseWhen("1h").at > Date.now() + 59 * MIN);

// --- DST: a whole-day/month hop keeps the wall-clock time -------------------
{
  // US DST starts 2027-03-14 (spring forward). 09:00 the day before + 1day = 09:00.
  const beforeSpring = new Date(2027, 2, 13, 9, 0, 0, 0).getTime();
  const after = at("1day", beforeSpring);
  const shifted = new Date(beforeSpring).getTimezoneOffset() !== new Date(after).getTimezoneOffset();
  check(
    "1day across a DST change keeps the wall clock",
    new Date(after).getHours() === 9 && (!shifted || after - beforeSpring === 23 * HOUR),
    String(new Date(after)),
  );
  {
    // The boundary form still lands on the next day's 04:00 (a shortened day is
    // still one day — calendar arithmetic, not +24h).
    const b = at("1d", beforeSpring);
    check(
      "1d across a DST change lands on the next day 04:00",
      b === new Date(2027, 2, 14, 4, 0, 0, 0).getTime() && new Date(b).getHours() === 4,
      String(new Date(b)),
    );
  }
  check("1mo across a DST change keeps the wall clock", new Date(at("1mo", beforeSpring)).getHours() === 9);
  check("sub-day units stay exact ms across DST", at("2h", beforeSpring) - beforeSpring === 2 * HOUR);
}

// --- the FE passes the day start: a static scan (1.7) ------------------------
// Every parseWhen( call under public/js/ and plugins/*/client/ passes
// (x, Date.now(), whenOptions()), every whenHint( call passes
// whenOptions().dayStartHour, and nothing names the retired WHEN_HINT. A
// parseWhen handed on uncalled (a .map(parseWhen)) would hide a call, so it
// fails too.
function walkWithParent(node, visit, parent = null) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walkWithParent(child, visit, node));
    else if (value && typeof value.type === "string") walkWithParent(value, visit, node);
  }
}
const nameOf = (node) => (node?.type === "Identifier" ? node.name : node?.type === "MemberExpression" && !node.computed ? node.property.name : null);
const isBareCall = (node, name) => node?.type === "CallExpression" && node.arguments.length === 0 && node.callee.type === "Identifier" && node.callee.name === name;
const isDateNow = (node) => node?.type === "CallExpression" && node.arguments.length === 0 && node.callee.type === "MemberExpression"
  && !node.callee.computed && node.callee.object.type === "Identifier" && node.callee.object.name === "Date" && node.callee.property.name === "now";
const isDayStartOption = (node) => node?.type === "MemberExpression" && !node.computed && node.property.name === "dayStartHour" && isBareCall(node.object, "whenOptions");
const WHEN_FNS = new Set(["parseWhen", "whenHint"]);
const NO_WHEN_HINT = "names WHEN_HINT (gone since 1.7: whenHint(whenOptions().dayStartHour))";
const UNCALLED = "on uncalled; call it with its whenOptions()";
// Each returns the problem a node shows (falsy for none), given its parent and
// a function that reads its source text.
const WHEN_RULES = [
  (node) => ((node.type === "Identifier" && node.name === "WHEN_HINT") || (node.type === "Literal" && node.value === "WHEN_HINT")) && NO_WHEN_HINT,
  (node, parent, text) => node.type === "CallExpression" && nameOf(node.callee) === "parseWhen"
    && (node.arguments.length !== 3 || !isDateNow(node.arguments[1]) || !isBareCall(node.arguments[2], "whenOptions"))
    && `${text()} does not pass (x, Date.now(), whenOptions())`,
  (node, parent, text) => node.type === "CallExpression" && nameOf(node.callee) === "whenHint"
    && (node.arguments.length !== 1 || !isDayStartOption(node.arguments[0]))
    && `${text()} does not pass whenOptions().dayStartHour`,
  // A bare parseWhen handed on (a .map(parseWhen)) would hide a call.
  (node, parent) => node.type === "Identifier" && WHEN_FNS.has(node.name) && parent
    && !["ImportSpecifier", "ExportSpecifier"].includes(parent.type)
    && !(parent.type === "CallExpression" && parent.callee === node)
    && !(parent.type === "MemberExpression" && parent.property === node && parent.object !== node)
    && `hands ${node.name} ${UNCALLED}`,
  // ns.parseWhen handed on (a .map(ns.parseWhen)) hides a call the same way.
  (node, parent, text) => node.type === "MemberExpression" && !node.computed && WHEN_FNS.has(node.property.name)
    && !(parent?.type === "CallExpression" && parent.callee === node)
    && `hands ${text()} ${UNCALLED}`,
  // A renamed binding would be called under a name this scan does not read.
  (node) => node.type === "ImportSpecifier" && WHEN_FNS.has(node.imported.name) && node.local.name !== node.imported.name
    && `renames ${node.imported.name}; keep its own name`,
  (node) => node.type === "ExportSpecifier" && WHEN_FNS.has(node.local.name) && node.exported.name !== node.local.name
    && `renames ${node.local.name}; keep its own name`,
];
function whenCallsOf(file, src) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  const problems = [];
  let calls = 0;
  walkWithParent(ast, (node, parent) => {
    if (node.type === "CallExpression" && nameOf(node.callee) === "parseWhen") calls += 1;
    const text = () => src.slice(node.start, node.end);
    for (const rule of WHEN_RULES) {
      const problem = rule(node, parent, text);
      if (problem) problems.push(`${file}:${src.slice(0, node.start).split("\n").length}: ${problem}`);
    }
  });
  return { calls, problems };
}
{
  // The checker on synthetic sources first, so the real scan cannot pass vacuously.
  const header = 'import { parseWhen, whenHint } from "/shared/wake-when.js";\nimport { whenOptions } from "/js/core/state.js";\n';
  const good = whenCallsOf("good.js", `${header}parseWhen(a, Date.now(), whenOptions());\nns.parseWhen(b, Date.now(), whenOptions());\nwhenHint(whenOptions().dayStartHour);\n`);
  check("scan (synthetic): the right calls pass", good.calls === 2 && good.problems.length === 0, good.problems.join("; "));
  const badCalls = [
    "parseWhen(a);",
    "parseWhen(a, Date.now());",
    "parseWhen(a, now, whenOptions());",
    "parseWhen(a, Date.now(), { dayStartHour: 4 });",
    "parseWhen(a, Date.now(), whenOptions(), extra);",
    "ns.parseWhen(a);",
    "[a].map(parseWhen);",
    "[a].map(ns.parseWhen);",
    'import { parseWhen as pw } from "/shared/wake-when.js";\npw(a);',
    'export { parseWhen as pw };',
    "[a].map(whenHint);",
    "const hint = ns.whenHint;",
    'import { whenHint as wh } from "/shared/wake-when.js";\nwh(4);',
    "whenHint();",
    "whenHint(4);",
    "whenHint(whenOptions());",
    'import { WHEN_HINT } from "/shared/wake-when.js";',
    "say(ns.WHEN_HINT);",
  ];
  const missed = badCalls.filter((line) => !whenCallsOf("bad.js", `${header}${line}\n`).problems.length);
  check("scan (synthetic): each wrong call or WHEN_HINT use fails", missed.length === 0, missed.join(" | "));
}
{
  // whenOptions() (public/js/core/state.js): the served dayStartHour, its 0
  // kept (`??`, never `||`), 4 without a config or from an older server's.
  const { workspaceSlice, whenOptions } = await import("../public/js/core/state.js");
  const seen = [whenOptions().dayStartHour];
  for (const config of [{ dayStartHour: 0 }, { dayStartHour: 7 }, {}]) {
    workspaceSlice.set({ config });
    seen.push(whenOptions().dayStartHour);
  }
  check("whenOptions(): 4 with no config, the served 0 and 7, 4 from an older server's config", JSON.stringify(seen) === "[4,0,7,4]", JSON.stringify(seen));
}
{
  const files = listFiles(["public/js/**/*.js", "plugins/*/client/**/*.js"]);
  let calls = 0;
  const callers = new Set();
  const problems = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    if (!/parseWhen|whenHint|WHEN_HINT/.test(src)) continue;
    const found = whenCallsOf(file, src);
    calls += found.calls;
    if (found.calls) callers.add(file);
    problems.push(...found.problems);
  }
  // Today: the WAKE editor (3), the Linear Plan (2) and the Slack wake dialog (1).
  check("scan: the FE's parseWhen calls are found (not a vacuous pass)", files.length > 50 && calls >= 6 && callers.size >= 3, `${files.length} files, ${calls} calls in ${[...callers].join(", ")}`);
  check("scan: every FE parseWhen( passes whenOptions(), every whenHint( its dayStartHour, and no file names WHEN_HINT", problems.length === 0, problems.join("; "));
}

finish("probe-wake-when");
