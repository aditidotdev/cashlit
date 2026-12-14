import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppConfig } from "./config";
import type { FieldCipher } from "./crypto";
import type { Db } from "./db/client";
import { ingestionIssues, notifications } from "./db/schema";
import { type IssueReason, partialFieldsSchema } from "./ingest/parser";
import { ISSUE_FIELDS_PURPOSE } from "./ingest/screenshot";
import { createLedgerRepo, LedgerError, type TransactionView } from "./ledger/repo";
import { coveredUpTo } from "./reconcile/coverage";
import { type Day, dayOf, daysBetween } from "./reconcile/days";
import { createStore } from "./reconcile/store";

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
export type Reminder = StatementStale;
export type DueNotification = Reminder & { id: number };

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

/** `from` is inside the quiet time, `to` is not; it may run past midnight. */
export function isQuiet(
  now: Date,
  { from, to }: { from: string; to: string },
  timeZone: string,
): boolean {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(now);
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

export function createNotifier(db: Db, cipher: FieldCipher, config: AppConfig): Notifier {
  const tz = config.ledger.display_timezone;
  const { sources, quiet_hours } = config.ingestion;
  const repo = createLedgerRepo(db, cipher, config);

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
        .where(eq(ingestionIssues.id, issueId as string));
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

  return {
    async instant() {
      const rows = await db
        .select()
        .from(notifications)
        .where(and(inArray(notifications.kind, [...INSTANT_KINDS]), isNull(notifications.sentAt)))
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
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, "system");
        const covered = coveredUpTo(await store.files(await store.accountId()));
        const stale = staleStatement(covered, dayOf(now, tz), sources.statement);
        if (!stale) return [];

        // One per covered day: a new statement moves that day, and the count starts again.
        const reminders = new Map<string, Reminder>([
          [`statement_stale:${stale.coveredUpTo}`, stale],
        ]);
        await tx
          .insert(notifications)
          .values(
            [...reminders].map(([dedupeKey, { kind, ...payload }]) => ({
              kind,
              dedupeKey,
              payload,
            })),
          )
          .onConflictDoNothing({ target: notifications.dedupeKey });
        const unsent = await tx
          .select({ id: notifications.id, dedupeKey: notifications.dedupeKey })
          .from(notifications)
          .where(
            and(
              inArray(notifications.dedupeKey, [...reminders.keys()]),
              isNull(notifications.sentAt),
            ),
          );
        return unsent.flatMap(({ id, dedupeKey }) => {
          const reminder = reminders.get(dedupeKey);
          return reminder ? [{ id, ...reminder }] : [];
        });
      });
    },

    async markSent(id) {
      const [row] = await db
        .update(notifications)
        .set({ sentAt: sql`coalesce(${notifications.sentAt}, now())` })
        .where(eq(notifications.id, id))
        .returning({ id: notifications.id });
      if (!row) throw new LedgerError("not_found");
    },
  };
}
