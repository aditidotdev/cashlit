/**
 * Calendar periods in the display time zone (IST by default), returned as UTC
 * instants for querying. Times are stored in UTC; "today" means today in IST.
 * Works for any IANA zone, including ones with daylight saving.
 */

export const PERIODS = ["today", "week", "month"] as const;
export type Period = (typeof PERIODS)[number];
export type WeekStart = "monday" | "sunday";

export interface LocalDate {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
}

export interface PeriodBounds {
  period: Period;
  /** Inclusive, UTC. */
  start: Date;
  /** Exclusive, UTC. */
  end: Date;
  /** First and last local calendar day, "YYYY-MM-DD", for labels. */
  firstDay: string;
  lastDay: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock fields of an instant in a time zone. */
function wallClock(instant: Date, timeZone: string) {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(instant)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  return parts;
}

/** Offset of the zone from UTC at that instant, in ms (IST: +19 800 000). */
function offsetMs(instant: Date, timeZone: string): number {
  const w = wallClock(instant, timeZone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The local calendar date of an instant. */
export function localDate(instant: Date, timeZone: string): LocalDate {
  const { year, month, day } = wallClock(instant, timeZone);
  return { year, month, day };
}

/** Adds days to a calendar date (handles month and year ends). */
export function addDays(date: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday. */
function weekday(date: LocalDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

export function isoDay(date: LocalDate): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.year}-${pad(date.month)}-${pad(date.day)}`;
}

/** The UTC instant of local midnight at the start of a calendar date. */
export function startOfLocalDay(date: LocalDate, timeZone: string): Date {
  const guess = Date.UTC(date.year, date.month - 1, date.day);
  // First pass uses the offset at the guess; the second corrects for a DST change in between.
  let instant = guess - offsetMs(new Date(guess), timeZone);
  instant = guess - offsetMs(new Date(instant), timeZone);
  return new Date(instant);
}

/**
 * Bounds of today / this week / this month, as of `now`, in `timeZone`.
 * Weeks start on `weekStart`; months are calendar months.
 */
export function periodBounds(
  period: Period,
  now: Date,
  timeZone: string,
  weekStart: WeekStart = "monday",
): PeriodBounds {
  const today = localDate(now, timeZone);
  let first: LocalDate;
  let afterLast: LocalDate;

  switch (period) {
    case "today":
      first = today;
      afterLast = addDays(today, 1);
      break;
    case "week": {
      const startIndex = weekStart === "monday" ? 1 : 0;
      first = addDays(today, -((weekday(today) - startIndex + 7) % 7));
      afterLast = addDays(first, 7);
      break;
    }
    case "month":
      first = { year: today.year, month: today.month, day: 1 };
      afterLast =
        today.month === 12
          ? { year: today.year + 1, month: 1, day: 1 }
          : { year: today.year, month: today.month + 1, day: 1 };
      break;
  }

  return {
    period,
    start: startOfLocalDay(first, timeZone),
    end: startOfLocalDay(afterLast, timeZone),
    firstDay: isoDay(first),
    lastDay: isoDay(addDays(afterLast, -1)),
  };
}

/** Moves an instant to another calendar date, keeping its local time of day. */
export function withLocalDate(instant: Date, date: LocalDate, timeZone: string): Date {
  const msIntoDay =
    instant.getTime() - startOfLocalDay(localDate(instant, timeZone), timeZone).getTime();
  return new Date(startOfLocalDay(date, timeZone).getTime() + msIntoDay);
}

/**
 * The same local wall-clock time, `days` calendar days earlier
 * ("90 lunch yesterday" at 14:05 IST → yesterday 14:05 IST).
 */
export function shiftLocalDays(now: Date, days: number, timeZone: string): Date {
  return withLocalDate(now, addDays(localDate(now, timeZone), -days), timeZone);
}

function isRealDate(d: LocalDate): boolean {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
  return (
    t.getUTCFullYear() === d.year && t.getUTCMonth() === d.month - 1 && t.getUTCDate() === d.day
  );
}

const DAY_MONTH = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/;

/**
 * A date typed in chat → a calendar date. Accepts date words from config
 * ("today", "yesterday", "kal") and day-first dates: "10/12", "10-12-2026", "10.12.26".
 * Without a year it means the most recent such date (in January, "28/12" is last December).
 */
export function parseDateText(
  text: string,
  now: Date,
  timeZone: string,
  dateWords: Record<string, number>,
): LocalDate | null {
  const t = text.trim().toLowerCase();
  const today = localDate(now, timeZone);
  const back = dateWords[t];
  if (back !== undefined) return addDays(today, -back);

  const m = DAY_MONTH.exec(t);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (m[3] !== undefined) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = { year, month, day };
    return isRealDate(d) ? d : null;
  }
  const thisYear = { year: today.year, month, day };
  const isFuture = isoDay(thisYear) > isoDay(today);
  const d = isFuture ? { ...thisYear, year: today.year - 1 } : thisYear;
  return isRealDate(d) ? d : null;
}
