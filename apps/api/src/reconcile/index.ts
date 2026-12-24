import { randomUUID } from "node:crypto";
import { and, eq, gte, lte } from "drizzle-orm";
import type { AppConfig } from "../config";
import type { FieldCipher } from "../crypto";
import type { Db } from "../db/client";
import { reviewItems, statementLines } from "../db/schema";
import { type Actor, LedgerError, type TransactionView } from "../ledger/repo";
import type { UserScope } from "../users";
import {
  checkStatement,
  lineIdentities,
  type StatementInput,
  type StatementLineInput,
  StatementRejected,
} from "./chain";
import { coverageGaps, type DayRange, isFullyCovered } from "./coverage";
import { type Day, dayOf, shiftDay } from "./days";
import { matchLines } from "./match";
import { createStore } from "./store";

export { type StatementInput, type StatementLineInput, StatementRejected } from "./chain";

/** known: imported before. The others are the line states in the database. */
export type LineOutcome = "known" | "matched" | "added" | "held";

export interface ImportReport {
  periodStart: Day;
  periodEnd: Day;
  lastDayPartial: boolean;
  /** First day the owner logged by hand; null when nothing is logged yet. */
  startDay: Day | null;
  counts: Record<LineOutcome, number> & {
    /** Of the added lines, how many are from before startDay. */
    history: number;
    /** Entries newly flagged as not in the statement. */
    missing: number;
  };
  /** Days no imported statement covers. */
  gaps: DayRange[];
  /** Same order as the lines given. */
  lines: { row: number; outcome: LineOutcome; history: boolean; daysApart: number | null }[];
}

/** Answers the owner can give in /review. */
export const ANSWERS = ["same", "separate", "cash", "duplicate", "keep"] as const;
export type Answer = (typeof ANSWERS)[number];

export interface Reconciler {
  /**
   * Run after an entry was logged or changed: it may be a payment an earlier
   * import already added, or tell the category of others. Returns how many entries
   * were linked to a bank line or filed.
   * Does nothing while an import is running; the next review or import catches up.
   */
  settle(): Promise<number>;
  /** All or nothing. A dry run does exactly the same work, then rolls it back. */
  importStatement(
    input: StatementInput,
    actor: Actor,
    options?: { dryRun?: boolean; now?: Date },
  ): Promise<ImportReport>;
  /** Returns the entry the question was about; changed = false if it was already answered. */
  resolve(
    reviewId: string,
    answer: Answer,
    actor: Actor,
  ): Promise<{ changed: boolean; transaction: TransactionView }>;
}

/** Thrown to undo a dry run; carries the report out of the transaction. */
class DryRun extends Error {
  constructor(readonly report: ImportReport) {
    super("dry run");
  }
}

/** Where an overlapping file disagrees with what was imported before. */
function checkOverlap(
  s: StatementInput,
  newKeys: Map<string, StatementLineInput>,
  known: { lineKey: string; txnDate: Day }[],
  files: Parameters<typeof isFullyCovered>[1],
): void {
  const knownKeys = new Set(known.map((k) => k.lineKey));
  for (const k of known) {
    const mayBeMissing = s.lastDayPartial && k.txnDate === s.periodEnd;
    if (!newKeys.has(k.lineKey) && !mayBeMissing) {
      throw new StatementRejected("overlap_differs", undefined, k.txnDate);
    }
  }
  for (const [key, line] of newKeys) {
    if (!knownKeys.has(key) && isFullyCovered(line.date, files)) {
      throw new StatementRejected("overlap_differs", line.row, line.date);
    }
  }
}

/** Works for `user` only (D-047): their statements, entries and questions. */
export function createReconciler(
  db: Db,
  cipher: FieldCipher,
  config: AppConfig,
  user: UserScope,
): Reconciler {
  const rules = config.reconcile;
  const tz = config.ledger.display_timezone;

  return {
    async importStatement(s, actor, { dryRun = false, now = new Date() } = {}) {
      checkStatement(s, rules, dayOf(now, tz));

      const run = db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, actor, user);
        await store.lock();
        const account = await store.accountId();

        const filesBefore = await store.files(account);
        const latest = filesBefore.at(-1);
        if (latest && latest.last4 !== s.accountLast4) throw new StatementRejected("wrong_account");
        await store.settle(account);

        // Which lines are new?
        const keys = lineIdentities(s.lines).map((id) =>
          cipher.fingerprint("statement_line:v1", `${rules.account}|${id}`),
        );
        const known = await tx
          .select({ lineKey: statementLines.lineKey, txnDate: statementLines.txnDate })
          .from(statementLines)
          .where(
            and(
              eq(statementLines.userId, user()),
              eq(statementLines.accountId, account),
              gte(statementLines.txnDate, s.periodStart),
              lte(statementLines.txnDate, s.periodEnd),
            ),
          );
        const byKey = new Map(s.lines.map((l, i) => [keys[i] as string, l]));
        checkOverlap(s, byKey, known, filesBefore);
        const knownKeys = new Set(known.map((k) => k.lineKey));
        const fresh = s.lines.flatMap((line, i) => {
          const key = keys[i] as string;
          return knownKeys.has(key) ? [] : [{ line, key, index: i }];
        });

        // Which of them are already in the ledger?
        const startDay = await store.startDay();
        const entries = await store.unlinkedEntries(
          account,
          shiftDay(s.periodStart, -rules.window_days),
          shiftDay(s.periodEnd, rules.window_days),
        );
        const matches = new Map(
          matchLines(
            fresh.map(({ line }) => ({ ...line, day: line.date })),
            entries,
            { autoDays: rules.auto_match_days, windowDays: rules.window_days },
          ).map((m) => [m.line, m]),
        );

        const importId = await store.saveFile(account, s, fresh.length);
        const report: ImportReport = {
          periodStart: s.periodStart,
          periodEnd: s.periodEnd,
          lastDayPartial: s.lastDayPartial,
          startDay,
          counts: {
            known: s.lines.length - fresh.length,
            matched: 0,
            added: 0,
            held: 0,
            history: 0,
            missing: 0,
          },
          gaps: [],
          lines: s.lines.map((l) => ({
            row: l.row,
            outcome: "known",
            history: false,
            daysApart: null,
          })),
        };

        for (const [n, { line, key, index }] of fresh.entries()) {
          const match = matches.get(n);
          const entryId = match ? (entries[match.entry]?.id as string) : null;
          const id = randomUUID();
          const history = !match && (startDay === null || line.date < startDay);
          let outcome: Exclude<LineOutcome, "known">;
          let transactionId: string | null = null;
          if (match?.certain && entryId) {
            outcome = "matched";
            transactionId = entryId;
            await store.enrichEntry(entryId, line, line);
          } else if (match) {
            outcome = "held";
          } else {
            outcome = "added";
            transactionId = await store.addEntry(id, line, line);
          }
          await tx.insert(statementLines).values({
            id,
            userId: user(),
            importId,
            accountId: account,
            lineKey: key,
            txnDate: line.date,
            amountPaise: line.amountPaise,
            direction: line.direction,
            refNo: line.refNo,
            isHistory: history,
            state: outcome,
            transactionId,
            heldDetailsEnc: outcome === "held" ? store.encryptHeld(line) : null,
          });
          // An open "not in the statement" question must be closed before a new one is asked.
          if (entryId) await store.closeAnswered(entryId);
          if (outcome === "held") {
            await tx.insert(reviewItems).values({
              userId: user(),
              kind: "confirm_match",
              transactionId: entryId as string,
              lineId: id,
            });
          }
          report.counts[outcome]++;
          if (history) report.counts.history++;
          report.lines[index] = {
            row: line.row,
            outcome,
            history,
            daysApart: match?.daysApart ?? null,
          };
        }

        // Days that are covered only now can settle entries next to an earlier line.
        await store.rematch(account);
        report.counts.missing = await store.flagMissing(account);
        await store.categorise();
        report.gaps = coverageGaps(await store.files(account));
        if (dryRun) throw new DryRun(report);
        return report;
      });

      try {
        return await run;
      } catch (err) {
        if (err instanceof DryRun) return err.report;
        throw err;
      }
    },

    async settle() {
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, "system", user);
        // Waiting for an import could outlast the bot's timeout, and the change is saved already.
        if (!(await store.tryLock())) return 0;
        return store.settle(await store.accountId());
      });
    },

    async resolve(reviewId, answer, actor) {
      return db.transaction(async (tx) => {
        const store = createStore(tx, cipher, config, actor, user);
        await store.lock();
        const account = await store.accountId();
        await store.settle(account);
        const [item] = await tx
          .select()
          .from(reviewItems)
          .where(and(eq(reviewItems.userId, user()), eq(reviewItems.id, reviewId)));
        // Already answered (a second tap, or settled by an edit): nothing left to do.
        if (!item) throw new LedgerError("not_found");
        const entry = async () => {
          const t = await store.repo.get(item.transactionId);
          if (!t) throw new LedgerError("not_found");
          return t;
        };
        if (item.resolvedAt) return { changed: false, transaction: await entry() };

        const fits =
          item.kind === "confirm_match"
            ? answer === "same" || answer === "separate"
            : answer === "cash" || answer === "duplicate" || answer === "keep";
        if (!fits) throw new LedgerError("invalid", "answer");

        if (answer === "same") await store.confirmSame(item);
        else if (answer === "separate") await store.confirmSeparate(item, "separate");
        else {
          if (answer === "cash") {
            await store.repo.update(item.transactionId, { paymentMethod: "cash" }, actor);
          } else if (answer === "duplicate") {
            await store.repo.softDelete(item.transactionId, actor);
          }
          await store.close(item, answer);
        }
        // "Separate" may leave the entry without a bank line: ask about it now, not next month.
        await store.flagMissing(account);
        await store.categorise();
        return { changed: true, transaction: await entry() };
      });
    },
  };
}
