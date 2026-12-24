import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { AppConfig } from "./config";
import type { FieldCipher } from "./crypto";
import type { Db } from "./db/client";
import { ingestionIssues, notifications } from "./db/schema";
import { type IssueReason, partialFieldsSchema } from "./ingest/parser";
import { ISSUE_FIELDS_PURPOSE } from "./ingest/screenshot";
import { type PeriodBounds, periodBounds } from "./ledger/periods";
import { createLedgerRepo, LedgerError, type Summary, type TransactionView } from "./ledger/repo";
import { type Budget, createPlansRepo } from "./plans";
import { coveredUpTo } from "./reconcile/coverage";
import { type Day, dayOf, daysBetween, noonOf } from "./reconcile/days";
import { createReconcileQueries } from "./reconcile/queries";
import { createStore } from "./reconcile/store";
import { type FilingStats, filingStats } from "./reports/filing";
import {
  type BillDue,
  type BudgetLevel,
  billsDue,
  budgetLevel,
  clockIn,
  monthlyReportDue,
  percentUsed,
  previousPeriod,
  weeklyReportDue,
} from "./reports/schedule";
import type { UserScope } from "./users";

/**
 * Messages the bot sends on its own. The bot asks every few minutes what is
 * due, sends it, then reports it as sent. A row per reminder with a unique
 * dedupe key is what makes each one go out once.
 */

/** The newest day any statement covers is too long ago. */
export interface StatementStale {
  kind: "statement_stale";
  coveredUpTo: Day;
  daysAgo: number;
}

/** One category's budget for a month, and what is spent of it. */
export interface BudgetStatus {
  category: { id: number; slug: string; name: string; emoji: string };
  spentPaise: number;
  budgetPaise: number;
  percent: number;
}

export interface BudgetAlert extends BudgetStatus {
  kind: "budget_alert";
  level: BudgetLevel;
  /** The day the numbers are from. */
  day: Day;
}

export interface BillReminder extends Omit<BillDue, "id"> {
  kind: "bill_due";
}

export interface PeriodReport {
  kind: "weekly_report" | "monthly_report";
  summary: Summary;
  /** Spent in the period before; null when nothing was recorded then. */
  previousSpentPaise: number | null;
  /** For the month the period ends in. */
  budgets: BudgetStatus[];
  /** Payments that were never logged only show up once a statement covers them. */
  coveredUpTo: Day | null;
  filing: FilingStats;
  toReview: number;
}

export type Reminder = StatementStale | BudgetAlert | BillReminder | PeriodReport;
export type DueNotification = Reminder & { id: number };

/** Something that may be due. The key makes it go out once; `build` runs only while it is unsent. */
interface Candidate {
  kind: Reminder["kind"];
  dedupeKey: string;
  /** null: there is nothing to say after all. */
  build: () => Promise<Reminder | null>;
}

/**
 * What became of a screenshot the owner just shared. Built when it is sent, from
 * the stored id, so it shows the entry as it is by then.
 */
export type ScreenshotNews =
  | {
      kind: "screenshot_saved";
      transaction: TransactionView;
      /** An entry typed by hand has the same amount and day. */
      typedToo: boolean;
    }
  | { kind: "screenshot_known"; transaction: TransactionView }
  | {
      kind: "screenshot_unread";
      reason: IssueReason;
      amountPaise: number | null;
      occurredAt: Date | null;
    };
export type InstantNotification = ScreenshotNews & { id: number };
const INSTANT_KINDS = [
  "screenshot_saved",
  "screenshot_known",
  "screenshot_unread",
] as const satisfies readonly ScreenshotNews["kind"][];
const INSTANT_BATCH = 10;

export interface Notifier {
  /** Answers to something the owner just did. Quiet hours don't apply. Oldest first. */
  instant(): Promise<InstantNotification[]>;
  /** What to send now; empty during quiet hours. Only things that are still true. */
  due(now?: Date): Promise<DueNotification[]>;
  /** Safe to repeat. */
  markSent(id: number): Promise<void>;
}

/** Each budget with what is spent of it in `month`. */
export function budgetStatuses(budgets: Budget[], month: Summary): BudgetStatus[] {
  const spent = new Map(month.debit.byCategory.map((l) => [l.category?.slug, l.totalPaise]));
  return budgets.map(({ category, amountPaise: budgetPaise }) => {
    const spentPaise = spent.get(category.slug) ?? 0;
    return {
      category,
      spentPaise,
      budgetPaise,
      percent: percentUsed(spentPaise, budgetPaise),
    };
  });
}

/** `from` is inside the quiet time, `to` is not; it may run past midnight. */
export function isQuiet(
  now: Date,
  { from, to }: { from: string; to: string },
  timeZone: string,
): boolean {
  const time = clockIn(now, timeZone);
  return from <= to ? from <= time && time < to : time >= from || time < to;
}

export function staleStatement(
  covered: Day | null,
  today: Day,
  rule: { enabled: boolean; stale_after_days: number },
): StatementStale | null {
  if (!rule.enabled || rule.stale_after_days === 0 || covered === null) return null;
  const daysAgo = daysBetween(covered, today);
  return daysAgo >= rule.stale_after_days
    ? { kind: "statement_stale", coveredUpTo: covered, daysAgo }
    : null;
}

/** `user`'s reminders and news only (D-047). The bot asks for each of its users in turn. */
export function createNotifier(
  db: Db,
  cipher: FieldCipher,
  config: AppConfig,
  user: UserScope,
): Notifier {
  const { display_timezone: tz, week_starts_on } = config.ledger;
  const { sources, quiet_hours } = config.ingestion;
  const { reminders } = config;
  const repo = createLedgerRepo(db, cipher, config, user);
  const queries = createReconcileQueries(db, cipher, config, user);
  const plans = createPlansRepo(db, cipher, config, user);
  const own = (t: { userId: AnyPgColumn }) => eq(t.userId, user());

  async function newsFor(kind: string, payload: unknown): Promise<ScreenshotNews | null> {
    const { transactionId, typedToo, issueId } = payload as {
      transactionId?: string;
      typedToo?: boolean;
      issueId?: string;
    };
    if (kind === "screenshot_unread") {
      const [issue] = await db
        .select()
        .from(ingestionIssues)
        .where(and(own(ingestionIssues), eq(ingestionIssues.id, issueId as string)));
      if (!issue) return null;
      const { amountPaise, occurredAt } = partialFieldsSchema.parse(
        JSON.parse(cipher.decrypt(issue.fieldsEnc, ISSUE_FIELDS_PURPOSE)),
      );
      return {
        kind,
        reason: issue.reason as IssueReason,
        amountPaise,
        occurredAt: occurredAt === null ? null : new Date(occurredAt),
      };
    }
    const transaction = await repo.get(transactionId as string);
    if (!transaction) return null;
    return kind === "screenshot_saved"
      ? { kind, transaction, typedToo: typedToo === true }
      : { kind: "screenshot_known", transaction };
  }

  const covered = () =>
    db.transaction(async (tx) => {
      const store = createStore(tx, cipher, config, "system", user);
      return coveredUpTo(await store.files(await store.accountId()));
    });

  async function report(
    kind: PeriodReport["kind"],
    bounds: PeriodBounds,
  ): Promise<PeriodReport | null> {
    // Settles what it can first, so the totals below are the latest.
    const { remaining } = await queries.nextReview();
    const summary = await repo.summary(bounds);
    if (summary.count === 0) return null;
    const previous = await repo.summary(previousPeriod(bounds, tz, week_starts_on));
    const month =
      bounds.period === "month"
        ? summary
        : await repo.summary(periodBounds("month", noonOf(bounds.lastDay, tz), tz));
    return {
      kind,
      summary,
      previousSpentPaise: previous.count === 0 ? null : previous.debit.totalPaise,
      budgets: budgetStatuses(await plans.listBudgets(), month),
      coveredUpTo: await covered(),
      filing: await filingStats(db, user(), bounds),
      toReview: remaining,
    };
  }

  /** Everything that is true now, sent or not. Most urgent first. */
  async function findCandidates(now: Date): Promise<Candidate[]> {
    const today = dayOf(now, tz);
    const found: Candidate[] = [];
    const ready = (dedupeKey: string, reminder: Reminder) =>
      found.push({ kind: reminder.kind, dedupeKey, build: async () => reminder });

    const bills = billsDue(today, await plans.listBills(), reminders.bills.late_days);
    for (const { id, ...bill } of bills) {
      ready(`bill_due:${id}:${bill.dueDay}`, { kind: "bill_due", ...bill });
    }

    const budgets = await plans.listBudgets();
    if (budgets.length > 0) {
      const month = periodBounds("month", now, tz);
      for (const b of budgetStatuses(budgets, await repo.summary(month))) {
        const level = budgetLevel(b.percent, today, month, reminders.budget_alerts);
        if (level === null) continue;
        const key = `budget_alert:${b.category.slug}:${month.firstDay}:${level}`;
        ready(key, { kind: "budget_alert", ...b, level, day: today });
      }
    }

    // One per covered day: a new statement moves that day, and the count starts again.
    const stale = staleStatement(await covered(), today, sources.statement);
    if (stale) ready(`statement_stale:${stale.coveredUpTo}`, stale);

    const week = weeklyReportDue(now, reminders.weekly_report, tz, week_starts_on);
    const month = monthlyReportDue(now, reminders.monthly_report, tz);
    for (const [kind, bounds] of [
      ["monthly_report", month],
      ["weekly_report", week],
    ] as const) {
      if (!bounds) continue;
      found.push({
        kind,
        dedupeKey: `${kind}:${bounds.firstDay}`,
        build: () => report(kind, bounds),
      });
    }
    return found;
  }

  return {
    async instant() {
      const rows = await db
        .select()
        .from(notifications)
        .where(
          and(
            own(notifications),
            inArray(notifications.kind, [...INSTANT_KINDS]),
            isNull(notifications.sentAt),
          ),
        )
        .orderBy(asc(notifications.id))
        .limit(INSTANT_BATCH);
      const news: InstantNotification[] = [];
      for (const { id, kind, payload } of rows) {
        const item = await newsFor(kind, payload);
        if (item) news.push({ id, ...item });
      }
      return news;
    },

    async due(now = new Date()) {
      if (isQuiet(now, quiet_hours, tz)) return [];
      const candidates = await findCandidates(now);
      if (candidates.length === 0) return [];
      const byKey = new Map(candidates.map((c) => [c.dedupeKey, c]));
      await db
        .insert(notifications)
        .values(candidates.map(({ kind, dedupeKey }) => ({ userId: user(), kind, dedupeKey })))
        .onConflictDoNothing({ target: [notifications.userId, notifications.dedupeKey] });
      const unsent = await db
        .select({ id: notifications.id, dedupeKey: notifications.dedupeKey })
        .from(notifications)
        .where(
          and(
            own(notifications),
            inArray(notifications.dedupeKey, [...byKey.keys()]),
            isNull(notifications.sentAt),
          ),
        )
        .orderBy(asc(notifications.id));
      const due: DueNotification[] = [];
      for (const { id, dedupeKey } of unsent) {
        const reminder = await byKey.get(dedupeKey)?.build();
        if (reminder) due.push({ id, ...reminder });
      }
      return due;
    },

    async markSent(id) {
      const [row] = await db
        .update(notifications)
        .set({ sentAt: sql`coalesce(${notifications.sentAt}, now())` })
        .where(and(own(notifications), eq(notifications.id, id)))
        .returning({ id: notifications.id });
      if (!row) throw new LedgerError("not_found");
    },
  };
}
