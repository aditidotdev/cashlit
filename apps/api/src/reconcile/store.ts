import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { createCategoriser } from "../categorise";
import { type AppConfig, accountForMethod } from "../config";
import type { FieldCipher } from "../crypto";
import {
  accounts,
  auditLog,
  categories,
  categoryGuesses,
  payees,
  type REVIEW_RESOLUTIONS,
  reviewItems,
  statementImports,
  statementLines,
  transactions,
} from "../db/schema";
import {
  type Actor,
  createLedgerRepo,
  type Executor,
  PURPOSE as LEDGER_PURPOSE,
} from "../ledger/repo";
import type { UserScope } from "../users";
import type { StatementInput, StatementLineInput } from "./chain";
import { type Coverage, coveredUpTo, isFullyCovered } from "./coverage";
import { type Day, dayOf, noonOf, shiftDay, startOfDay } from "./days";
import { matchLines } from "./match";

/** What an entry needs from its bank line, besides date, amount, direction and reference. */
type LineDetails = Pick<StatementLineInput, "method" | "payee" | "upiId" | "note" | "kind">;
type LineFacts = {
  date: Day;
  direction: "debit" | "credit";
  amountPaise: number;
  refNo: string | null;
};
type LineRow = typeof statementLines.$inferSelect;
type ReviewRow = typeof reviewItems.$inferSelect;
export type Resolution = (typeof REVIEW_RESOLUTIONS)[number];

const PURPOSE = {
  last4: "statement_imports.account_last4",
  opening: "statement_imports.opening_paise",
  closing: "statement_imports.closing_paise",
  held: "statement_lines.held_details",
} as const;
/** The parser's "I don't know" payment method: never replaces what the owner chose. */
const UNKNOWN_METHOD = "other";
/** With the user's id: each user's reconciling waits in its own line. */
const LOCK_KEY = 4_201;

/**
 * Reconciliation steps inside one open database transaction. Imports and review
 * answers are built from these, so both follow the same rules.
 */
export function createStore(
  tx: Executor,
  cipher: FieldCipher,
  config: AppConfig,
  actor: Actor,
  user: UserScope,
) {
  const repo = createLedgerRepo(tx, cipher, config, user);
  const categoriser = createCategoriser(tx, cipher, config, repo, user);
  /** This user's rows of a table. */
  const own = (t: { userId: AnyPgColumn }) => eq(t.userId, user());
  const rules = config.reconcile;
  const tz = config.ledger.display_timezone;

  async function accountId(): Promise<number> {
    const [row] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.slug, rules.account));
    if (!row) throw new Error(`account "${rules.account}" is missing: has reference data synced?`);
    return row.id;
  }

  async function categoryFor(kind: LineDetails["kind"]): Promise<number | null> {
    const slug = kind === null ? undefined : rules.kind_categories[kind];
    if (slug === undefined) return null;
    const [row] = await tx
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.slug, slug), isNull(categories.archivedAt)));
    return row?.id ?? null;
  }

  const bankPayee = (d: LineDetails) => (d.payee ? { name: d.payee, upiId: d.upiId } : null);

  /** The first day the owner logged something by hand. Older bank lines are history. */
  async function startDay(): Promise<Day | null> {
    const [row] = await tx
      .select({ at: transactions.occurredAt })
      .from(transactions)
      .where(
        and(own(transactions), eq(transactions.source, "manual"), isNull(transactions.deletedAt)),
      )
      .orderBy(asc(transactions.occurredAt))
      .limit(1);
    return row ? dayOf(row.at, tz) : null;
  }

  async function files(account: number): Promise<(Coverage & { last4: string })[]> {
    const rows = await tx
      .select()
      .from(statementImports)
      .where(and(own(statementImports), eq(statementImports.accountId, account)))
      .orderBy(asc(statementImports.createdAt));
    return rows.map((r) => ({
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      lastDayPartial: r.lastDayPartial,
      openingPaise: Number(cipher.decrypt(r.openingPaiseEnc, PURPOSE.opening)),
      closingPaise: Number(cipher.decrypt(r.closingPaiseEnc, PURPOSE.closing)),
      last4: cipher.decrypt(r.accountLast4Enc, PURPOSE.last4),
    }));
  }

  async function saveFile(account: number, s: StatementInput, newLines: number): Promise<string> {
    const id = randomUUID();
    await tx.insert(statementImports).values({
      id,
      userId: user(),
      accountId: account,
      accountLast4Enc: cipher.encrypt(s.accountLast4, PURPOSE.last4),
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      lastDayPartial: s.lastDayPartial,
      openingPaiseEnc: cipher.encrypt(String(s.openingPaise), PURPOSE.opening),
      closingPaiseEnc: cipher.encrypt(String(s.closingPaise), PURPOSE.closing),
      lineCount: s.lines.length,
      newLineCount: newLines,
    });
    await tx.insert(auditLog).values({
      userId: user(),
      entityType: "statement_import",
      entityId: id,
      action: "import",
      actor,
      after: {
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        lines: s.lines.length,
        newLines,
      },
    });
    return id;
  }

  /** Entries no bank line stands for yet, and that aren't waiting for an answer. */
  async function unlinkedEntries(account: number, from: Day, to: Day) {
    const rows = await tx
      .select({
        id: transactions.id,
        direction: transactions.direction,
        amountPaise: transactions.amountPaise,
        occurredAt: transactions.occurredAt,
        refNo: transactions.refNo,
        source: transactions.source,
      })
      .from(transactions)
      .where(
        and(
          own(transactions),
          eq(transactions.accountId, account),
          isNull(transactions.deletedAt),
          gte(transactions.occurredAt, startOfDay(from, tz)),
          lt(transactions.occurredAt, startOfDay(shiftDay(to, 1), tz)),
          sql`not exists (select 1 from ${statementLines} l where l.transaction_id = transactions.id)`,
          sql`not exists (select 1 from ${reviewItems} r where r.transaction_id = transactions.id
              and r.kind = 'confirm_match' and r.resolved_at is null)`,
        ),
      )
      .orderBy(asc(transactions.occurredAt), asc(transactions.id));
    return rows.map((r) => ({ ...r, day: dayOf(r.occurredAt, tz) }));
  }

  /** A new entry that says what the bank line says. Returns its id. */
  async function addEntry(lineId: string, line: LineFacts, d: LineDetails): Promise<string> {
    const { transaction } = await repo.create(
      {
        amountPaise: line.amountPaise,
        direction: line.direction,
        occurredAt: noonOf(line.date, tz),
        paymentMethod: d.method,
        categoryId: await categoryFor(d.kind),
        bankPayee: bankPayee(d),
        note: d.note,
        refNo: line.refNo,
        source: "statement",
        clientRef: `stmt:${lineId}`,
      },
      actor,
    );
    return transaction.id;
  }

  /** Fills what the owner left out. Never replaces their category, note, payee or time. */
  async function enrichEntry(id: string, line: LineFacts, d: LineDetails): Promise<void> {
    const entry = await repo.get(id);
    if (!entry) throw new Error("linked entry vanished");
    const payee = bankPayee(d);
    const sameAccount =
      d.method !== UNKNOWN_METHOD && accountForMethod(config.ledger, d.method) === rules.account;
    // A split entry has no category of its own, and must not get one.
    const unfiled = entry.category === null && entry.parts.length === 0;
    const categoryId = unfiled ? await categoryFor(d.kind) : null;
    await repo.update(
      id,
      {
        ...(entry.refNo === null && line.refNo !== null ? { refNo: line.refNo } : {}),
        ...(entry.payeeName === null && payee ? { bankPayee: payee } : {}),
        ...(sameAccount ? { paymentMethod: d.method } : {}),
        ...(categoryId !== null ? { categoryId } : {}),
      },
      actor,
    );
    // The same UPI reference: the bank and Google Pay name the same payee.
    if (entry.source === "screenshot" && line.refNo !== null && entry.refNo === line.refNo) {
      if (payee && entry.payeeName !== null && entry.payeeFromBank) {
        await repo.linkPayees(payee, { name: entry.payeeName, upiId: null });
      }
    }
  }

  const encryptHeld = (d: LineDetails) =>
    cipher.encrypt(
      JSON.stringify({
        method: d.method,
        payee: d.payee,
        upiId: d.upiId,
        note: d.note,
        kind: d.kind,
      }),
      PURPOSE.held,
    );

  /** Closes a question and records the answer in the audit log. */
  async function close(item: ReviewRow, resolution: Resolution): Promise<void> {
    const [after] = await tx
      .update(reviewItems)
      .set({ resolution, resolvedAt: sql`now()` })
      .where(and(own(reviewItems), eq(reviewItems.id, item.id)))
      .returning();
    await tx.insert(auditLog).values({
      userId: user(),
      entityType: "review_item",
      entityId: item.id,
      action: "update",
      actor,
      before: item,
      after,
    });
  }

  async function heldLine(item: ReviewRow): Promise<{ line: LineRow; details: LineDetails }> {
    const [line] = await tx
      .select()
      .from(statementLines)
      .where(and(own(statementLines), eq(statementLines.id, item.lineId as string)));
    if (!line?.heldDetailsEnc) throw new Error("held line has no details");
    return {
      line,
      details: JSON.parse(cipher.decrypt(line.heldDetailsEnc, PURPOSE.held)) as LineDetails,
    };
  }

  const facts = (l: LineRow): LineFacts => ({
    date: l.txnDate,
    direction: l.direction,
    amountPaise: l.amountPaise,
    refNo: l.refNo,
  });

  async function settleLine(id: string, state: "matched" | "added", transactionId: string) {
    await tx
      .update(statementLines)
      .set({ state, transactionId, heldDetailsEnc: null, updatedAt: sql`now()` })
      .where(and(own(statementLines), eq(statementLines.id, id)));
  }

  /** "Yes, same payment." */
  async function confirmSame(item: ReviewRow): Promise<void> {
    const { line, details } = await heldLine(item);
    await enrichEntry(item.transactionId, facts(line), details);
    await settleLine(line.id, "matched", item.transactionId);
    await close(item, "same");
  }

  /** "No, separate": the bank line gets its own entry. */
  async function confirmSeparate(item: ReviewRow, as: "separate" | "obsolete"): Promise<void> {
    const { line, details } = await heldLine(item);
    await settleLine(line.id, "added", await addEntry(line.id, facts(line), details));
    await close(item, as);
  }

  /**
   * Closes questions that edits in the chat have already answered: the entry was
   * undone, moved to cash, or no longer has the line's amount. Entries hidden by
   * /delete_all are left alone, because its undo brings them back.
   */
  async function settleStale(account: number): Promise<void> {
    const open = await tx
      .select({ item: reviewItems, entry: transactions, line: statementLines })
      .from(reviewItems)
      .innerJoin(transactions, eq(transactions.id, reviewItems.transactionId))
      .leftJoin(statementLines, eq(statementLines.id, reviewItems.lineId))
      .where(
        and(own(reviewItems), isNull(reviewItems.resolvedAt), isNull(transactions.deletedBatch)),
      );
    for (const { item, entry, line } of open) {
      const gone = entry.deletedAt !== null || entry.accountId !== account;
      if (item.kind === "not_in_statement") {
        if (gone) await close(item, "obsolete");
      } else if (
        gone ||
        entry.amountPaise !== line?.amountPaise ||
        entry.direction !== line.direction
      ) {
        await confirmSeparate(item, "obsolete");
      }
    }
  }

  /** A "not in the statement" question is moot once a bank line turned up for the entry. */
  async function closeAnswered(transactionId: string): Promise<void> {
    const open = await tx
      .select()
      .from(reviewItems)
      .where(
        and(
          own(reviewItems),
          isNull(reviewItems.resolvedAt),
          eq(reviewItems.kind, "not_in_statement"),
          eq(reviewItems.transactionId, transactionId),
        ),
      );
    for (const item of open) await close(item, "obsolete");
  }

  /**
   * Asks about entries the bank doesn't show. Only when their day and the days a
   * late posting could take are covered, and never again after "keep".
   */
  async function flagMissing(account: number): Promise<number> {
    const covered = await files(account);
    const last = coveredUpTo(covered);
    const first = await startDay();
    if (last === null || first === null) return 0;
    const asked = new Set(
      (
        await tx
          .select({ id: reviewItems.transactionId })
          .from(reviewItems)
          .where(
            and(
              own(reviewItems),
              eq(reviewItems.kind, "not_in_statement"),
              or(isNull(reviewItems.resolvedAt), eq(reviewItems.resolution, "keep")),
            ),
          )
      ).map((r) => r.id),
    );
    const missing = (await unlinkedEntries(account, first, last)).filter(
      (e) =>
        !asked.has(e.id) &&
        isFullyCovered(e.day, covered) &&
        isFullyCovered(shiftDay(e.day, rules.window_days), covered),
    );
    if (missing.length > 0) {
      await tx
        .insert(reviewItems)
        .values(
          missing.map((e) => ({ userId: user(), kind: "not_in_statement", transactionId: e.id })),
        );
    }
    return missing.length;
  }

  /** The bank's details of a line that got its own entry, read back from that entry. */
  async function detailsOfCopy(copyId: string) {
    const copy = await repo.get(copyId);
    if (!copy) throw new Error("linked entry vanished");
    const [payee] = await tx
      .select({ identifiers: payees.rawIdentifiersEnc })
      .from(transactions)
      .innerJoin(payees, eq(payees.id, transactions.payeeId))
      .where(and(own(transactions), eq(transactions.id, copyId)));
    const upiIds: string[] = payee?.identifiers
      ? JSON.parse(cipher.decrypt(payee.identifiers, LEDGER_PURPOSE.payeeIdentifiers))
      : [];
    const details: LineDetails = {
      method: copy.paymentMethod,
      payee: copy.payeeFromBank ? copy.payeeName : null,
      upiId: upiIds[0] ?? null,
      note: null,
      kind: null,
    };
    return { copy, details };
  }

  /** The entry's category was chosen by code and the owner hasn't said anything about it. */
  async function isOpenGuess(transactionId: string): Promise<boolean> {
    const [row] = await tx
      .select({ outcome: categoryGuesses.outcome })
      .from(categoryGuesses)
      .where(and(own(categoryGuesses), eq(categoryGuesses.transactionId, transactionId)));
    return row?.outcome === "open";
  }

  /**
   * Entries the owner typed or shared as a screenshot, without a bank line, except
   * those they said are separate or fine.
   */
  async function rematchable(account: number, covered: readonly Coverage[]) {
    const [from] = covered.map((c) => c.periodStart).sort();
    const to = coveredUpTo(covered);
    if (from === undefined || to === null) return [];
    const entries = (
      await unlinkedEntries(
        account,
        shiftDay(from, -rules.auto_match_days),
        shiftDay(to, rules.auto_match_days),
      )
    ).filter((e) => e.source !== "statement");
    if (entries.length === 0) return [];
    const settled = await tx
      .select({ id: reviewItems.transactionId })
      .from(reviewItems)
      .where(
        and(
          own(reviewItems),
          inArray(
            reviewItems.transactionId,
            entries.map((e) => e.id),
          ),
          inArray(reviewItems.resolution, ["separate", "keep"]),
        ),
      );
    const decided = new Set(settled.map((r) => r.id));
    return entries.filter((e) => !decided.has(e.id));
  }

  /**
   * An entry logged or corrected after the import may be a payment the import
   * already added. Links the bank line to the owner's entry and undoes the copy.
   * Only pairs the import itself would have linked without asking. Returns how many.
   */
  async function rematch(account: number): Promise<number> {
    const covered = await files(account);
    const entries = await rematchable(account, covered);
    if (entries.length === 0) return 0;
    const lines = await tx
      .select({ line: statementLines })
      .from(statementLines)
      .innerJoin(transactions, eq(transactions.id, statementLines.transactionId))
      .where(
        and(
          own(statementLines),
          eq(statementLines.accountId, account),
          eq(statementLines.state, "added"),
          inArray(
            statementLines.amountPaise,
            entries.map((e) => e.amountPaise),
          ),
          // Hidden by /delete_all: its undo brings the copy back.
          isNull(transactions.deletedBatch),
        ),
      )
      .orderBy(asc(statementLines.txnDate), asc(statementLines.id));

    const pairs = matchLines(
      lines.map(({ line }) => ({ ...line, day: line.txnDate })),
      entries,
      { autoDays: rules.auto_match_days, windowDays: rules.auto_match_days },
    );
    if (pairs.length === 0) return 0;
    const usable = new Set<number | undefined>((await repo.listCategories()).map((c) => c.id));
    let linked = 0;
    for (const pair of pairs) {
      const line = lines[pair.line]?.line;
      const entry = entries[pair.entry];
      if (!line?.transactionId || !entry) continue;
      // The bank line of a payment on an uncovered day may still come: don't take a neighbour's.
      if (pair.daysApart > 0 && !isFullyCovered(entry.day, covered)) continue;

      const { copy, details } = await detailsOfCopy(line.transactionId);
      await enrichEntry(entry.id, facts(line), details);
      const mine = await repo.get(entry.id);
      const filed = copy.category?.id;
      // What the owner chose on the copy moves over. A guess doesn't: it is made again.
      const unfiled = mine?.category === null || (await isOpenGuess(entry.id));
      if (mine && unfiled && mine.parts.length === 0 && !(await isOpenGuess(copy.id))) {
        if (copy.parts.length > 0) {
          const parts = copy.parts.map((p) => ({
            amountPaise: p.amountPaise,
            categoryId: usable.has(p.category?.id) ? (p.category?.id ?? null) : null,
            label: p.label,
          }));
          await repo.update(entry.id, { parts }, actor);
        } else if (usable.has(filed)) {
          await repo.update(entry.id, { categoryId: filed }, actor);
        }
      }
      await tx
        .update(statementLines)
        .set({
          state: "matched",
          transactionId: entry.id,
          isHistory: false,
          updatedAt: sql`now()`,
        })
        .where(and(own(statementLines), eq(statementLines.id, line.id)));
      if (!copy.deletedAt) await repo.softDelete(copy.id, actor);
      await closeAnswered(entry.id);
      linked++;
    }
    return linked;
  }

  /**
   * Catches up with everything done in the chat since the last import, then files
   * what can be filed. Returns how many entries were linked or filed.
   */
  async function settle(account: number): Promise<number> {
    await settleStale(account);
    const linked = await rematch(account);
    return linked + (await categoriser.run());
  }

  /** Like lock(), but returns false instead of waiting. */
  async function tryLock(): Promise<boolean> {
    const [row] = await tx.execute<{ ok: boolean }>(
      sql`select pg_try_advisory_xact_lock(${LOCK_KEY}, hashtext(${user()})) as ok`,
    );
    return row?.ok === true;
  }

  return {
    repo,
    user,
    tryLock,
    lock: () => tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY}, hashtext(${user()}))`),
    categorise: categoriser.run,
    accountId,
    startDay,
    files,
    saveFile,
    unlinkedEntries,
    addEntry,
    enrichEntry,
    detailsOfCopy,
    encryptHeld,
    confirmSame,
    confirmSeparate,
    close,
    closeAnswered,
    settle,
    rematch,
    flagMissing,
  };
}
