import type { ReconcileConfig } from "../config";
import type { LineKind } from "../config/reconcile";
import { type Day, isDay } from "./days";

/** One bank line as the parser reads it. Money in paise, days in India. */
export interface StatementLineInput {
  /** Row in the bank's file, for messages. */
  row: number;
  date: Day;
  direction: "debit" | "credit";
  amountPaise: number;
  /** Balance after this line. */
  balancePaise: number;
  method: string;
  refNo: string | null;
  payee: string | null;
  upiId: string | null;
  note: string | null;
  kind: LineKind | null;
}

export interface StatementInput {
  accountLast4: string;
  periodStart: Day;
  periodEnd: Day;
  /** Made on its last day: more may happen later that day. */
  lastDayPartial: boolean;
  openingPaise: number;
  closingPaise: number;
  /** Oldest first. */
  lines: StatementLineInput[];
}

export type RejectCode =
  | "bad_period"
  | "too_many_lines"
  | "bad_amount"
  | "date_outside_period"
  | "balance_chain"
  | "closing_differs"
  | "wrong_account"
  | "overlap_differs";

/** The whole file is refused and nothing is saved. Carries a code and a row, never content. */
export class StatementRejected extends Error {
  constructor(
    readonly code: RejectCode,
    readonly row?: number,
    readonly day?: Day,
  ) {
    super(code);
    this.name = "StatementRejected";
  }
}

/**
 * The balance chain: each balance must follow from the one before. The parser
 * checks this too; repeating it here means no caller can import a file with a
 * line missing or an amount misread.
 */
export function checkStatement(s: StatementInput, config: ReconcileConfig, today: Day): void {
  if (
    !isDay(s.periodStart) ||
    !isDay(s.periodEnd) ||
    s.periodStart > s.periodEnd ||
    s.periodEnd > today
  ) {
    throw new StatementRejected("bad_period");
  }
  if (s.lines.length > config.max_lines) throw new StatementRejected("too_many_lines");
  let balance = s.openingPaise;
  for (const line of s.lines) {
    const ok =
      Number.isSafeInteger(line.amountPaise) &&
      line.amountPaise > 0 &&
      line.amountPaise <= config.max_amount_paise;
    if (!ok) throw new StatementRejected("bad_amount", line.row);
    if (!isDay(line.date) || line.date < s.periodStart || line.date > s.periodEnd) {
      throw new StatementRejected("date_outside_period", line.row);
    }
    balance += line.direction === "credit" ? line.amountPaise : -line.amountPaise;
    if (balance !== line.balancePaise) throw new StatementRejected("balance_chain", line.row);
  }
  if (balance !== s.closingPaise) throw new StatementRejected("closing_differs");
}

/**
 * What identifies each line, whichever file it comes from: day, direction,
 * amount, balance after it, and a counter for lines equal in all of those
 * (₹50 out, ₹50 in, ₹50 out leaves the same balance twice).
 */
export function lineIdentities(lines: readonly StatementLineInput[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = [l.date, l.direction, l.amountPaise, l.balancePaise].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}|${n}`;
  });
}
