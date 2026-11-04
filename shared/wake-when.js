// @ts-check
// wake-when.js — the pure "when" parser behind WAKE's deferral verbs (sleep /
// wait until / park until). Isomorphic model in shared/ (FE + probe consumers).
// Import-free by design so a probe can serve it standalone and the browser
// serves it from /shared/ (same rule as core/util.js).
//
// One input box, two shapes:
//   DURATION  "45m" · "1.5h" · "4d" · "2w" · "3months" · "1months3d1h5m" · "1w 2d"
//   DATE      "8/14" (the next occurrence) · "8/14/2027" · "8/14/26" · ISO
//             "2027-08-14" -> that day 00:00
// Spaces are decoration ("1w 2d" === "1w2d"); units are case-insensitive and take
// their long forms (m/min/mins/minute/minutes, h/hr/hrs/hour/hours, d/day/days,
// w/wk/wks/week/weeks, mo/mon/mos/month/months).
//
// NOTE `m` is MINUTES (it used to be a 30-day month) — months are now spelled
// mo/month/months, which is the only reading that lets "1h5m" mean what it says.
//
// NOTE the bare `d` is a DAY BOUNDARY, not 24 hours: n days out, rounded DOWN to
// the configured day start (the `dayStartHour` option, 0-23; 4 by default in
// this module, and the FE passes the server's /api/config.dayStartHour). A day
// BEGINS at that hour, so the hours before it still belong to the day before.
// Spell the exact 24-hour multiple `day`/`days` ("1day" = 24h from now, wall
// clock kept). So with a 04:00 day start, at 10:30 Tue: "1d" -> Wed 04:00,
// "1day" -> Wed 10:30; between midnight and 04:00 the rounding lands on the
// 04:00 that starts the day already in progress ("1d" at 02:15 Tue -> Tue
// 04:00), which the editor's live preview spells out. With a midnight day start
// "1d" is simply tomorrow 00:00.
//
// Everything resolves to an ABSOLUTE local timestamp HERE, because the store only
// accepts a finite FUTURE date (task-store inv 1): an unparseable, zero, past or
// today input must fail loudly at the input rather than reach the command as a
// rejected POST. Whole months and days ride CALENDAR arithmetic (not fixed ms) so
// "3months" keeps the day-of-month (clamped at short months) and "4days" keeps the
// wall-clock time across a DST transition — the same reason task-store's
// startOfTomorrow uses setDate().

export const WHEN_PLACEHOLDER = "1h30m · 4d · 3months · 8/14";

// The hour a day starts at when the caller names none (or an invalid one): what
// a bare `d` rounds down to.
const DEFAULT_DAY_START_HOUR = 4;

function dayStartOf(hour) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_DAY_START_HOUR;
}

// 0 -> "midnight", 12 -> "noon", else "<h%12>am|pm" (4 -> "4am", 13 -> "1pm").
function hourWord(hour) {
  if (hour === 0) return "midnight";
  if (hour === 12) return "noon";
  return `${hour % 12}${hour < 12 ? "am" : "pm"}`;
}

// The input's hint, naming the hour the bare `d` lands on and both date shapes.
export function whenHint(dayStartHour = DEFAULT_DAY_START_HOUR) {
  const day = hourWord(dayStartOf(dayStartHour));
  return `try 45m · 1.5h · 4d (${day}) · 2days (exact) · 2w · 3months · 1w2d · 8/14 · 2027-08-14 · 8/14/2027`;
}

const DAY_MS = 24 * 3600e3;
const UNIT_MS = { m: 60e3, h: 3600e3 };
// Alternation order is match order in JS: every long form precedes the prefix it
// starts with, so "mo"/"min" are never eaten by the bare "m".
const TERM_RE =
  /^(\d+(?:\.\d+)?|\.\d+)(months|month|mos|mon|mo|minutes|minute|mins|min|m|weeks|week|wks|wk|w|days|day|d|hours|hour|hrs|hr|h)/i;
const DATE_RE = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/;
// ISO YYYY-MM-DD (a one-digit month or day is read too: 2027-8-4).
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

// m | h | dstart | d | w | mo — "m" is minutes (anything else starting with m is
// months) and the BARE "d" is the day-start boundary (`day`/`days` = exact 24h).
function unitKey(raw) {
  const u = raw.toLowerCase();
  if (u[0] === "m") return u === "m" || u.startsWith("min") ? "m" : "mo";
  if (u === "d") return "dstart";
  return u[0];
}

function sameDay(a, b) {
  return a.toDateString() === b.toDateString();
}

// A calendar month add that CLAMPS instead of overflowing (Jan 31 + 1mo -> Feb 28,
// not Mar 3, which is what a bare setMonth would do).
function addMonths(date, n) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return d;
}

// `startHour`:00 local of the day `n` day-boundaries ahead: the bare `d` unit. A
// day begins at `startHour`, so a wall clock still before it is inside the
// PREVIOUS day and gets rolled back one before counting (that is what "rounded
// down" means here — the day start at or before now+n days, never the one
// after; a midnight start never rolls back). Calendar arithmetic (setDate), so a
// DST day is still one day, like startOfTomorrow in task-store.
function startOfDayAhead(date, n, startHour) {
  const d = new Date(date.getTime());
  if (d.getHours() < startHour) d.setDate(d.getDate() - 1);
  d.setDate(d.getDate() + n);
  d.setHours(startHour, 0, 0, 0);
  return d;
}

// Local midnight of Y-M-D, or null when that isn't a real date (2/30, 13/1, 2/29
// of a common year) — Date rolls those over silently, so verify the round-trip.
function localDay(year, month, day) {
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return d;
}

function parseDurationText(text, now, shown, startHour, hint) {
  let rest = text;
  let months = 0;
  let days = 0;
  let dayStarts = 0;
  let ms = 0;
  let terms = 0;
  while (rest) {
    const m = TERM_RE.exec(rest);
    if (!m) return { ok: false, error: `can't read “${shown}” — ${hint}` };
    const n = Number(m[1]);
    if (!Number.isFinite(n)) return { ok: false, error: `can't read “${shown}” — ${hint}` };
    const unit = unitKey(m[2]);
    if (unit === "mo") months += n;
    else if (unit === "dstart") dayStarts += n;
    else if (unit === "d") days += n;
    else if (unit === "w") days += n * 7;
    else ms += n * UNIT_MS[unit];
    rest = rest.slice(m[0].length);
    terms += 1;
  }
  if (!terms) return { ok: false, error: `can't read “${shown}” — ${hint}` };
  // Whole months/days go through the calendar; the fractional remainders are plain
  // ms (half a month = 15 days, the old 30-day-month convention) and ride on TOP of
  // the `d` boundary, so "1d1h" is tomorrow 05:00 and "1.5d" tomorrow 16:00. A
  // purely fractional "0.5d" has no whole boundary to land on and stays an exact 12h.
  const wholeMonths = Math.trunc(months);
  const wholeDays = Math.trunc(days);
  const wholeDayStarts = Math.trunc(dayStarts);
  const remainderMs =
    ms +
    (months - wholeMonths) * 30 * DAY_MS +
    (days - wholeDays) * DAY_MS +
    (dayStarts - wholeDayStarts) * DAY_MS;
  let d = new Date(now);
  if (wholeMonths) d = addMonths(d, wholeMonths);
  if (wholeDays) d.setDate(d.getDate() + wholeDays);
  if (wholeDayStarts) d = startOfDayAhead(d, wholeDayStarts, startHour);
  const at = Math.round(d.getTime() + remainderMs);
  if (!Number.isFinite(at)) return { ok: false, error: `can't read “${shown}” — ${hint}` };
  if (at <= now) return { ok: false, error: `“${shown}” is zero — pick a real duration` };
  return { ok: true, at, kind: "duration" };
}

// {year (null for a bare M/D), month, day} of a date shape, or null.
function dateParts(text) {
  const iso = ISO_DATE_RE.exec(text);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const us = DATE_RE.exec(text);
  if (!us) return null;
  const year = us[3] == null ? null : us[3].length === 2 ? 2000 + Number(us[3]) : Number(us[3]);
  return { year, month: Number(us[1]), day: Number(us[2]) };
}

function parseDateText(text, now, shown, hint) {
  const parts = dateParts(text);
  if (!parts) return { ok: false, error: `can't read “${shown}” — ${hint}` };
  const { year, month, day } = parts;
  const today = new Date(now);
  const notReal = { ok: false, error: `“${shown}” isn't a real date` };
  if (year != null) {
    const d = localDay(year, month, day);
    if (!d) return notReal;
    if (sameDay(d, today)) return { ok: false, error: `“${shown}” is today — use a duration like 2h` };
    if (d.getTime() <= now) return { ok: false, error: `“${shown}” is in the past` };
    return { ok: true, at: d.getTime(), kind: "date" };
  }
  // Bare MM/DD = the NEXT occurrence. Today's own date is REFUSED rather than
  // silently rolled a year forward — losing a task for 12 months on a typo is the
  // one outcome worse than an error message.
  const thisYear = localDay(today.getFullYear(), month, day);
  if (thisYear && sameDay(thisYear, today)) {
    return { ok: false, error: `“${shown}” is today — use a duration like 2h` };
  }
  if (thisYear && thisYear.getTime() > now) return { ok: true, at: thisYear.getTime(), kind: "date" };
  for (let i = 1; i <= 8; i += 1) {
    // the +8 window lets a bare 2/29 find the next leap year
    const d = localDay(today.getFullYear() + i, month, day);
    if (d && d.getTime() > now) return { ok: true, at: d.getTime(), kind: "date" };
  }
  return notReal;
}

// parseWhen("1months3d1h5m") -> { ok:true, at, kind:"duration" }
// parseWhen("8/14")          -> { ok:true, at, kind:"date" }
// failure                    -> { ok:false, error } (a message meant for the user)
// `dayStartHour` (0-23; anything else reads as the default 4) is the hour the
// bare `d` rounds to and the hour the error's hint names.
export function parseWhen(raw, now = Date.now(), { dayStartHour = DEFAULT_DAY_START_HOUR } = {}) {
  const startHour = dayStartOf(dayStartHour);
  const hint = whenHint(startHour);
  const shown = String(raw == null ? "" : raw).trim();
  const text = shown.replace(/\s+/g, "");
  if (!text) return { ok: false, error: "type a duration (2h) or a date (8/14)" };
  // A duration never holds "/" or "-", so either one means a date was meant.
  if (text.includes("/") || text.includes("-")) return parseDateText(text, now, shown, hint);
  return parseDurationText(text, now, shown, startHour, hint);
}
