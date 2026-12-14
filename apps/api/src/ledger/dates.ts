import type { QuicklogConfig } from "../config";
import { addDays, isoDay, isRealDate, type LocalDate, localDate, weekday } from "./periods";

/**
 * Dates typed in chat: "10/12", "10 dec", "last friday", "2 days ago". Used for a
 * whole message (quick log) and for Edit → Date, so both read the same forms (D-039).
 * All word lists live in config/quicklog.yaml.
 */

/** A date found among other words, and the positions of the words that name it. */
export interface FoundDate {
  date: LocalDate;
  indexes: number[];
}

export type DateWords = Pick<
  QuicklogConfig,
  | "date_words"
  | "date_phrases"
  | "date_leads"
  | "last_words"
  | "weekdays"
  | "short_weekdays"
  | "months"
  | "days_ago"
  | "quantity_words"
>;

interface FindOptions {
  /**
   * "10.12" is also an amount (₹10.12), and "1/2 kg" a quantity. true when the
   * text can only be a date, so neither doubt applies.
   */
  onlyDate: boolean;
  /** May the number at `year` be one, given the date words before it? "10 dec 2000" may be ₹2000. */
  allowYear: (indexes: number[], year: number) => boolean;
}

const EDGE_PUNCT = /^[.,!?;:()"'[\]]+|[.,!?;:()"'[\]]+$/g;
const DAY_MONTH = /^(\d{1,2})([/.-])(\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/;
const ISO_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DAY = /^(\d{1,2})(?:st|nd|rd|th)?$/;
const YEAR = /^20\d\d$/;
/** "10dec", "10-dec", "10th-dec-2026" in one word. */
const DAY_MONTH_NAME = /^(\d{1,2})(?:st|nd|rd|th)?[/-]?([a-z]+)(?:[/-]?(20\d\d))?$/;

/** A lookup that ignores inherited names like "constructor". */
const lookup = (words: Record<string, number>, word: string | undefined): number | undefined =>
  word !== undefined && Object.hasOwn(words, word) ? words[word] : undefined;

/** Without a year: the most recent such date (in January, "28/12" is last December). */
function dateOf(
  day: number,
  month: number,
  year: number | null,
  today: LocalDate,
): LocalDate | null {
  let date = { year: year ?? today.year, month, day };
  if (year === null && isoDay(date) > isoDay(today)) date = { ...date, year: today.year - 1 };
  return isRealDate(date) ? date : null;
}

const fullYear = (text: string): number => (text.length === 2 ? 2000 + Number(text) : Number(text));

/** The first date in `words` (lower-case, edge punctuation removed), or null. */
export function findDate(
  words: readonly string[],
  now: Date,
  timeZone: string,
  config: DateWords,
  options: FindOptions,
): FoundDate | null {
  const today = localDate(now, timeZone);
  const phrases = Object.entries(config.date_phrases).map(([text, back]) => ({
    words: text.split(" "),
    back,
  }));
  const leads = new Set(config.date_leads);
  const lasts = new Set(config.last_words);
  const quantities = new Set(config.quantity_words);
  const endings = new Set(config.days_ago.endings);

  function at(i: number): FoundDate | null {
    const word = words[i] ?? "";
    const span = (length: number) => Array.from({ length }, (_, k) => i + k);
    const found = (date: LocalDate | null, length: number): FoundDate | null =>
      date && { date, indexes: span(length) };

    // "day before yesterday", then "yesterday"
    const phrase = phrases.find((p) => p.words.every((w, k) => words[i + k] === w));
    if (phrase) return found(addDays(today, -phrase.back), phrase.words.length);
    const back = lookup(config.date_words, word);
    if (back !== undefined) return found(addDays(today, -back), 1);

    // "10/12", "10/12/2026", "2026-12-10"
    const iso = ISO_DATE.exec(word);
    if (iso) return found(dateOf(Number(iso[3]), Number(iso[2]), Number(iso[1]), today), 1);
    const numeric = DAY_MONTH.exec(word);
    if (numeric) {
      const year = numeric[4] === undefined ? null : fullYear(numeric[4]);
      const doubtful = year === null && (numeric[2] === "." || quantities.has(words[i + 1] ?? ""));
      if (doubtful && !options.onlyDate) return null;
      return found(dateOf(Number(numeric[1]), Number(numeric[3]), year, today), 1);
    }

    // "10dec"
    const joined = DAY_MONTH_NAME.exec(word);
    const joinedMonth = lookup(config.months, joined?.[2]);
    if (joined && joinedMonth !== undefined) {
      const year = joined[3] === undefined ? null : Number(joined[3]);
      return found(dateOf(Number(joined[1]), joinedMonth, year, today), 1);
    }

    // "10 dec", "dec 10", either with a year
    const next = words[i + 1] ?? "";
    for (const [dayText, monthText] of [
      [word, next],
      [next, word],
    ] as const) {
      const day = DAY.exec(dayText);
      const month = lookup(config.months, monthText);
      if (!day || month === undefined) continue;
      const yearText = words[i + 2] ?? "";
      const hasYear = YEAR.test(yearText) && options.allowYear(span(2), i + 2);
      const year = hasYear ? Number(yearText) : null;
      const date = dateOf(Number(day[1]), month, year, today);
      if (date) return found(date, hasYear ? 3 : 2);
    }

    // "2 days ago"
    const unit = lookup(config.days_ago.units, next);
    if (/^\d{1,2}$/.test(word) && unit !== undefined && endings.has(words[i + 2] ?? "")) {
      return found(addDays(today, -Number(word) * unit), 3);
    }

    // "friday", "last friday", "on fri"
    const isLast = lasts.has(word);
    const name = isLast ? next : word;
    const target =
      lookup(config.weekdays, name) ??
      (isLast || leads.has(words[i - 1] ?? "") ? lookup(config.short_weekdays, name) : undefined);
    if (target === undefined) return null;
    const ago = (weekday(today) - target + 7) % 7;
    return found(addDays(today, -(isLast && ago === 0 ? 7 : ago)), isLast ? 2 : 1);
  }

  for (let i = 0; i < words.length; i++) {
    const found = at(i);
    if (!found) continue;
    // "on 10 dec": the "on" belongs to the date.
    if (leads.has(words[i - 1] ?? "")) found.indexes.unshift(i - 1);
    return found;
  }
  return null;
}

/** A text that is one date and nothing else, or null. */
export function parseDateText(
  text: string,
  now: Date,
  timeZone: string,
  config: DateWords,
): LocalDate | null {
  const words = text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(EDGE_PUNCT, ""));
  const found = findDate(words, now, timeZone, config, { onlyDate: true, allowYear: () => true });
  return found?.indexes.length === words.length ? found.date : null;
}
