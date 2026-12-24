import { and, asc, eq, isNotNull, isNull, max, type SQL, sql } from "drizzle-orm";
import type { AppConfig } from "../config";
import { SOURCES, type SourceName } from "../config/ingestion";
import type { FieldCipher } from "../crypto";
import type { Db } from "../db/client";
import {
  categoryGuesses,
  ingestionIssues,
  reviewItems,
  statementImports,
  statementLines,
  transactions,
} from "../db/schema";
import { type IssueReason, partialFieldsSchema } from "../ingest/parser";
import { ISSUE_FIELDS_PURPOSE } from "../ingest/screenshot";
import { sumToPaise } from "../ledger/money";
import type { TransactionView } from "../ledger/repo";
import { type FilingStats, filingStats } from "../reports/filing";
import type { UserScope } from "../users";
import { coverageGaps, coveredUpTo, type DayRange } from "./coverage";
import type { Day } from "./days";
import { createStore } from "./store";

export interface Tally {
  count: number;
  totalPaise: number;
}

/** How far the ledger and the bank agree. All zero in `unexplained` = fully reconciled. */
export interface ReconciliationStatus {
  lastImportAt: Date | null;
  coveredUpTo: Day | null;
  gaps: DayRange[];
  unexplained: {
    /** Bank lines whose entry was undone. */
    undone: Tally;
    /** Bank lines waiting for "same payment?". */
    held: Tally;
    /** Entries the bank doesn't show, not answered yet. */
    missing: Tally;
  };
}

export type ReviewCard =
  | {
      type: "confirm_match";
      id: string;
      /** No payee here: what the bank says about people stays out of the chat. */
      line: { date: Day; direction: "debit" | "credit"; amountPaise: number };
      transaction: TransactionView;
    }
  | { type: "not_in_statement"; id: string; transaction: TransactionView }
  | {
      /** A screenshot that couldn't be read: what is known about it. */
      type: "unread_screenshot";
      id: string;
      reason: IssueReason;
      sharedAt: Date;
      amountPaise: number | null;
      occurredAt: Date | null;
    }
  | { type: "needs_category"; transaction: TransactionView }
  /** The category was chosen by code, and not surely enough. */
  | { type: "check_category"; transaction: TransactionView };

export interface NextReview {
  /** Cards left, this one included. */
  remaining: number;
  card: ReviewCard | null;
}

export interface SourceStatus {
  source: SourceName;
  enabled: boolean;
  lastSeenAt: Date | null;
}

export interface ReconcileQueries {
  status(): Promise<ReconciliationStatus>;
  /**
   * The next thing to answer: open questions first, then screenshots that couldn't
   * be read, then entries without a category, then guessed categories to check, each
   * oldest first. `after` is the entry just skipped or filed.
   */
  nextReview(after?: string): Promise<NextReview>;
  sources(): Promise<SourceStatus[]>;
  /** How well entries of the last 30 days were filed without the owner. */
  filing(now?: Date): Promise<FilingStats>;
}

const FILING_DAYS = 30;

const tally = {
  count: sql<string>`count(*)`,
  total: sql<string | null>`sum(${transactions.amountPaise})`,
};
const toTally = (row: { count: string; total: string | null } | undefined): Tally => ({
  count: Number(row?.count ?? 0),
  totalPaise: sumToPaise(row?.total ?? null),
});

/** For `user` only (D-047). */
export function createReconcileQueries(
  db: Db,
  cipher: FieldCipher,
  config: AppConfig,
  user: UserScope,
): ReconcileQueries {
  return {
    async status() {
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, "system", user);
        const account = await store.accountId();
        const files = await store.files(account);
        const [latest] = await tx
          .select({ at: max(statementImports.createdAt) })
          .from(statementImports)
          .where(eq(statementImports.userId, user()));
        const [undone] = await tx
          .select(tally)
          .from(statementLines)
          .innerJoin(transactions, eq(transactions.id, statementLines.transactionId))
          .where(
            and(eq(statementLines.userId, user()), sql`${transactions.deletedAt} is not null`),
          );
        const [held] = await tx
          .select({
            count: sql<string>`count(*)`,
            total: sql<string | null>`sum(${statementLines.amountPaise})`,
          })
          .from(statementLines)
          .where(and(eq(statementLines.userId, user()), eq(statementLines.state, "held")));
        const [missing] = await tx
          .select(tally)
          .from(reviewItems)
          .innerJoin(transactions, eq(transactions.id, reviewItems.transactionId))
          .where(
            and(
              eq(reviewItems.userId, user()),
              eq(reviewItems.kind, "not_in_statement"),
              isNull(reviewItems.resolvedAt),
              isNull(transactions.deletedAt),
            ),
          );
        return {
          lastImportAt: latest?.at ?? null,
          coveredUpTo: coveredUpTo(files),
          gaps: coverageGaps(files),
          unexplained: {
            undone: toTally(undone),
            held: toTally(held),
            missing: toTally(missing),
          },
        };
      });
    },

    async nextReview(after) {
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, "system", user);
        await store.lock();
        await store.settle(await store.accountId());

        const open = await tx
          .select({ item: reviewItems, line: statementLines })
          .from(reviewItems)
          .innerJoin(transactions, eq(transactions.id, reviewItems.transactionId))
          .leftJoin(statementLines, eq(statementLines.id, reviewItems.lineId))
          .where(
            and(
              eq(reviewItems.userId, user()),
              isNull(reviewItems.resolvedAt),
              isNull(transactions.deletedAt),
            ),
          )
          .orderBy(asc(transactions.occurredAt), asc(reviewItems.id));

        const skipped = after ? await store.repo.get(after) : null;
        const entriesWhere = (which: SQL | undefined, afterSkipped: boolean) =>
          tx
            .select({ id: transactions.id })
            .from(transactions)
            .leftJoin(statementLines, eq(statementLines.transactionId, transactions.id))
            .where(
              and(
                eq(transactions.userId, user()),
                isNull(transactions.deletedAt),
                which,
                sql`${statementLines.isHistory} is not true`,
                sql`not exists (select 1 from ${reviewItems} r
                    where r.transaction_id = "transactions"."id" and r.resolved_at is null)`,
                skipped && afterSkipped
                  ? sql`(${transactions.occurredAt}, ${transactions.id}) >
                      (${skipped.occurredAt.toISOString()}::timestamptz, ${skipped.id}::uuid)`
                  : undefined,
              ),
            )
            .orderBy(asc(transactions.occurredAt), asc(transactions.id));

        // Guessed entries come last, so after one of them the others are done with.
        const [guess] = skipped
          ? await tx
              .select({ id: categoryGuesses.transactionId })
              .from(categoryGuesses)
              .where(
                and(
                  eq(categoryGuesses.userId, user()),
                  eq(categoryGuesses.transactionId, skipped.id),
                ),
              )
          : [];
        const checking = guess !== undefined;
        const uncategorised = checking
          ? []
          : await entriesWhere(
              and(
                isNull(transactions.categoryId),
                // A split entry counts only while one of its parts has no category.
                sql`(not exists (select 1 from transaction_parts pt
                      where pt.transaction_id = "transactions"."id" and pt.deleted_at is null)
                    or exists (select 1 from transaction_parts pt
                      where pt.transaction_id = "transactions"."id" and pt.deleted_at is null
                        and pt.category_id is null))`,
              ),
              true,
            );
        const guessed = await entriesWhere(
          and(isNotNull(transactions.categoryId), eq(transactions.status, "unconfirmed")),
          checking,
        );

        const issues = await tx
          .select()
          .from(ingestionIssues)
          .where(and(eq(ingestionIssues.userId, user()), isNull(ingestionIssues.resolvedAt)))
          .orderBy(asc(ingestionIssues.createdAt));

        const remaining = open.length + issues.length + uncategorised.length + guessed.length;
        const view = async (id: string) => {
          const t = await store.repo.get(id);
          if (!t) throw new Error("review entry vanished");
          return t;
        };
        const [question] = open;
        if (question) {
          const { item, line } = question;
          const transaction = await view(item.transactionId);
          if (!line)
            return { remaining, card: { type: "not_in_statement", id: item.id, transaction } };
          return {
            remaining,
            card: {
              type: "confirm_match",
              id: item.id,
              line: {
                date: line.txnDate,
                direction: line.direction,
                amountPaise: line.amountPaise,
              },
              transaction,
            },
          };
        }
        const [issue] = issues;
        if (issue) {
          const { amountPaise, occurredAt } = partialFieldsSchema.parse(
            JSON.parse(cipher.decrypt(issue.fieldsEnc, ISSUE_FIELDS_PURPOSE)),
          );
          return {
            remaining,
            card: {
              type: "unread_screenshot",
              id: issue.id,
              reason: issue.reason as IssueReason,
              sharedAt: issue.createdAt,
              amountPaise,
              occurredAt: occurredAt === null ? null : new Date(occurredAt),
            },
          };
        }
        const [next] = uncategorised;
        if (next) {
          return { remaining, card: { type: "needs_category", transaction: await view(next.id) } };
        }
        const [check] = guessed;
        if (!check) return { remaining, card: null };
        return { remaining, card: { type: "check_category", transaction: await view(check.id) } };
      });
    },

    filing: (now = new Date()) =>
      filingStats(db, user(), {
        start: new Date(now.getTime() - FILING_DAYS * 86_400_000),
        end: now,
      }),

    async sources() {
      const seen = new Map<SourceName, Date | null>(
        (
          await db
            .select({ source: transactions.source, at: max(transactions.createdAt) })
            .from(transactions)
            .where(eq(transactions.userId, user()))
            .groupBy(transactions.source)
        ).map((r) => [r.source, r.at]),
      );
      // A statement without new lines still counts as heard from the bank.
      const [file] = await db
        .select({ at: max(statementImports.createdAt) })
        .from(statementImports)
        .where(eq(statementImports.userId, user()));
      seen.set("statement", file?.at ?? null);
      return SOURCES.map((source) => ({
        source,
        enabled: config.ingestion.sources[source].enabled,
        lastSeenAt: seen.get(source) ?? null,
      }));
    },
  };
}
