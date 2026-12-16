import type { RemindersConfig } from "../config";
import { type PeriodBounds, periodBounds, type WeekStart } from "../ledger/periods";
import type { Bill } from "../plans";
import { type Day, dayOf, daysBetween, noonOf, shiftDay } from "../reconcile/days";

/** What is due at a given moment. No database here: dates and amounts in, answers out. */

/** "14:05" on the wall clock there. Compares as text. */
export function clockIn(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
}

type ReportRule = RemindersConfig["weekly_report"];

/** Has `time` on `day` passed, and not by more than the late days? */
function isDue(day: Day, { time, late_days }: ReportRule, now: Date, tz: string): boolean {
  const daysLate = daysBetween(day, dayOf(now, tz));
  if (daysLate < 0 || daysLate > late_days) return false;
  return daysLate > 0 || clockIn(now, tz) >= time;
}

/** The week to report on now: this one from its last evening on, or the last one if that is late. */
export function weeklyReportDue(
  now: Date,
  rule: ReportRule,
  tz: string,
  weekStart: WeekStart,
): PeriodBounds | null {
  if (!rule.enabled) return null;
  const week = periodBounds("week", now, tz, weekStart);
  const last = periodBounds("week", noonOf(shiftDay(week.firstDay, -1), tz), tz, weekStart);
  return [week, last].find((w) => isDue(w.lastDay, rule, now, tz)) ?? null;
}

/** The month before, from the 1st on. */
export function monthlyReportDue(now: Date, rule: ReportRule, tz: string): PeriodBounds | null {
  if (!rule.enabled) return null;
  const { firstDay } = periodBounds("month", now, tz);
  if (!isDue(firstDay, rule, now, tz)) return null;
  return periodBounds("month", noonOf(shiftDay(firstDay, -1), tz), tz);
}

/** The week or month before this one. */
export const previousPeriod = (p: PeriodBounds, tz: string, weekStart: WeekStart): PeriodBounds =>
  periodBounds(p.period, noonOf(shiftDay(p.firstDay, -1), tz), tz, weekStart);

/** How much of a budget is gone, rounded down: 100 means really used up. */
export const percentUsed = (spentPaise: number, budgetPaise: number): number =>
  Number((BigInt(spentPaise) * 100n) / BigInt(budgetPaise));

export type BudgetLevel = "warn" | "over";

/**
 * over: the budget is used up. warn: most of it is gone and spending runs ahead of
 * the month; 75% on the 25th is fine. `today` counts as a full day.
 */
export function budgetLevel(
  percent: number,
  today: Day,
  month: PeriodBounds,
  { warn_percent, ahead_points }: RemindersConfig["budget_alerts"],
): BudgetLevel | null {
  if (percent >= 100) return "over";
  const daysGone = daysBetween(month.firstDay, today) + 1;
  const daysInMonth = daysBetween(month.firstDay, month.lastDay) + 1;
  const ahead = percent - (daysGone * 100) / daysInMonth;
  return percent >= warn_percent && ahead >= ahead_points ? "warn" : null;
}

export interface BillDue {
  id: string;
  name: string;
  amountPaise: number | null;
  dueDay: Day;
  /** Negative once the day has passed. */
  daysLeft: number;
}

type BillRule = Pick<Bill, "day" | "months">;

/** The bill's day in a month (1-12), or null if it isn't due that month. */
function dueIn(bill: BillRule, year: number, month: number): Day | null {
  // Day 0 of the next month is the last day of this one.
  const last = new Date(Date.UTC(year, month, 0));
  if (bill.months && !bill.months.includes(last.getUTCMonth() + 1)) return null;
  last.setUTCDate(Math.min(bill.day, last.getUTCDate()));
  return last.toISOString().slice(0, 10);
}

/** Bills whose notice has started and whose day isn't too long ago, soonest first. */
export function billsDue(today: Day, bills: Bill[], lateDays: number): BillDue[] {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  return bills
    .flatMap((bill) =>
      [-1, 0, 1].flatMap((shift): BillDue[] => {
        const dueDay = dueIn(bill, year, month + shift);
        if (dueDay === null) return [];
        const daysLeft = daysBetween(today, dueDay);
        return daysLeft <= bill.noticeDays && daysLeft >= -lateDays
          ? [{ id: bill.id, name: bill.name, amountPaise: bill.amountPaise, dueDay, daysLeft }]
          : [];
      }),
    )
    .sort((a, b) => a.daysLeft - b.daysLeft);
}

/** The next time the bill is due: today or later. */
export function nextDue(today: Day, bill: BillRule): Day {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  for (let shift = 0; shift <= 12; shift++) {
    const day = dueIn(bill, year, month + shift);
    if (day !== null && day >= today) return day;
  }
  throw new Error("a bill is due at least once a year");
}
