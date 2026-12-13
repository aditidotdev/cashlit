import { addDays, isoDay, localDate, startOfLocalDay } from "../ledger/periods";

/** A calendar day in the display time zone, "YYYY-MM-DD". Sorts and compares as text. */
export type Day = string;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(day: Day) {
  const m = DAY.exec(day);
  if (!m) throw new Error("not a YYYY-MM-DD day");
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

/** True for a real calendar day ("2026-02-30" is not). */
export function isDay(text: string): boolean {
  return DAY.test(text) && isoDay(addDays(parts(text), 0)) === text;
}

export const shiftDay = (day: Day, days: number): Day => isoDay(addDays(parts(day), days));

/** Whole days from a to b (negative if b is earlier). */
export const daysBetween = (a: Day, b: Day): number =>
  (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

export const dayOf = (instant: Date, timeZone: string): Day => isoDay(localDate(instant, timeZone));

export const startOfDay = (day: Day, timeZone: string): Date =>
  startOfLocalDay(parts(day), timeZone);

/** Statements give no time, so their entries sit at local noon. */
export const noonOf = (day: Day, timeZone: string): Date =>
  new Date(startOfDay(day, timeZone).getTime() + 12 * 3_600_000);
