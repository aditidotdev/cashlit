import { type Day, shiftDay } from "./days";

/** The days one imported file covers, with its balances. */
export interface Coverage {
  periodStart: Day;
  periodEnd: Day;
  lastDayPartial: boolean;
  openingPaise: number;
  closingPaise: number;
}
export interface DayRange {
  from: Day;
  to: Day;
}

/** Last day with all its lines; may be before periodStart for a one-day partial file. */
const lastFullDay = (c: Pick<Coverage, "periodEnd" | "lastDayPartial">): Day =>
  c.lastDayPartial ? shiftDay(c.periodEnd, -1) : c.periodEnd;

export function isFullyCovered(
  day: Day,
  files: readonly Pick<Coverage, "periodStart" | "periodEnd" | "lastDayPartial">[],
): boolean {
  return files.some((c) => c.periodStart <= day && day <= lastFullDay(c));
}

/** Newest day any file reaches, or null without imports. */
export function coveredUpTo(files: readonly Pick<Coverage, "periodEnd">[]): Day | null {
  return files.reduce<Day | null>(
    (max, c) => (max === null || c.periodEnd > max ? c.periodEnd : max),
    null,
  );
}

/**
 * Days between the first and last file that no file covers. A hole is fine when
 * the balance before and after it is the same: the bank moved no money in it.
 */
export function coverageGaps(files: readonly Coverage[]): DayRange[] {
  const sorted = [...files].sort(
    (a, b) => a.periodStart.localeCompare(b.periodStart) || a.periodEnd.localeCompare(b.periodEnd),
  );
  const gaps: DayRange[] = [];
  let reached: Coverage | null = null;
  for (const file of sorted) {
    if (reached) {
      const from = shiftDay(lastFullDay(reached), 1);
      const to = shiftDay(file.periodStart, -1);
      if (from <= to && reached.closingPaise !== file.openingPaise) gaps.push({ from, to });
    }
    const further =
      !reached ||
      lastFullDay(file) > lastFullDay(reached) ||
      (lastFullDay(file) === lastFullDay(reached) && file.periodEnd > reached.periodEnd);
    if (further) reached = file;
  }
  return gaps;
}
