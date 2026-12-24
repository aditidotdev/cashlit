import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppConfig } from "../config";
import type { FieldCipher } from "../crypto";
import { categoryGuesses, payees, transactions } from "../db/schema";
import { createTextCategoriser } from "../ledger/quicklog";
import {
  type Direction,
  type Executor,
  type Guess,
  type LedgerRepo,
  PURPOSE,
} from "../ledger/repo";
import type { UserScope } from "../users";

/**
 * Files entries that have no category, by rules only (D-044). In this order:
 * the note's words, the owner's last answers for the payee, the payee's name.
 *
 * Memory has no store of its own: it is the owner's latest answers, read from the
 * ledger each time, so an edit or an undo corrects it by itself.
 */

/** The owner's latest answers for one payee, in one direction. */
export interface Answers {
  count: number;
  /** null: they differ, so this payee is never guessed. */
  categoryId: number | null;
}

export interface Waiting {
  direction: Direction;
  note: string | null;
  payee: { name: string; upiId: string | null } | null;
}

export interface GuessRules {
  /** Category ids by what the text says; null when it says nothing. */
  fromNote(note: string, direction: Direction): number | null;
  fromMerchant(name: string, upiId: string | null): number | null;
  /** From this many equal answers on, no need to ask. */
  sureAfter: number;
}

/** The category for one entry, or null to leave it for /review. */
export function guessCategory(
  entry: Waiting,
  answers: Answers | undefined,
  rules: GuessRules,
): Guess | null {
  // On money in, the note is the sender's and a shop's name usually means a refund.
  const paid = entry.direction === "debit";
  if (paid && entry.note !== null) {
    const categoryId = rules.fromNote(entry.note, entry.direction);
    if (categoryId !== null) return { categoryId, method: "note", sure: true };
  }
  if (answers) {
    if (answers.categoryId === null) return null;
    const sure = answers.count >= rules.sureAfter;
    return { categoryId: answers.categoryId, method: "payee", sure };
  }
  if (paid && entry.payee) {
    const categoryId = rules.fromMerchant(entry.payee.name, entry.payee.upiId);
    // A word in a name can mislead ("Hotel" is often a restaurant), so the owner checks it.
    if (categoryId !== null) return { categoryId, method: "merchant", sure: false };
  }
  return null;
}

/** Runs inside the caller's database transaction. */
export function createCategoriser(
  tx: Executor,
  cipher: FieldCipher,
  config: AppConfig,
  repo: LedgerRepo,
  user: UserScope,
) {
  const memory = config.categorise.payee_memory;
  const text = createTextCategoriser(config);
  const root = sql<string>`coalesce(${payees.sameAsId}, ${payees.id})`;

  /** Key: payee and direction. What the code chose counts only once the owner confirmed it. */
  async function ownersAnswers(): Promise<Map<string, Answers>> {
    const rows = await tx.execute<{
      payee: string;
      direction: Direction;
      count: string;
      lowest: number;
      highest: number;
    }>(sql`
      select payee, direction, count(*) as count,
             min(category_id) as lowest, max(category_id) as highest
      from (
        select coalesce(p.same_as_id, p.id) as payee, t.direction, t.category_id,
               row_number() over (
                 partition by coalesce(p.same_as_id, p.id), t.direction
                 order by t.occurred_at desc, t.id desc
               ) as n
        from transactions t
        join payees p on p.id = t.payee_id
        left join category_guesses g on g.transaction_id = t.id
        where t.user_id = ${user()}::uuid
          and t.deleted_at is null
          and t.category_id is not null
          and (g.outcome is null or g.outcome <> 'open')
      ) latest
      where n <= ${memory.look_back}
      group by payee, direction
    `);
    return new Map(
      rows.map((r) => [
        `${r.payee}:${r.direction}`,
        { count: Number(r.count), categoryId: r.lowest === r.highest ? r.lowest : null },
      ]),
    );
  }

  return {
    /**
     * Files what can be filed now and returns how many entries changed. Each entry
     * is guessed at most once; after that only the owner changes its category. A
     * guess still waiting for a check is settled when enough answers agree with it.
     */
    async run(): Promise<number> {
      const waiting = await tx
        .select({
          id: transactions.id,
          direction: transactions.direction,
          noteEnc: transactions.noteEnc,
          guessed: transactions.categoryId,
          root,
          nameEnc: payees.displayNameEnc,
          identifiersEnc: payees.rawIdentifiersEnc,
        })
        .from(transactions)
        .leftJoin(payees, eq(payees.id, transactions.payeeId))
        .leftJoin(categoryGuesses, eq(categoryGuesses.transactionId, transactions.id))
        .where(
          and(
            eq(transactions.userId, user()),
            isNull(transactions.deletedAt),
            eq(transactions.status, "unconfirmed"),
            sql`(
              (${transactions.categoryId} is null and ${categoryGuesses.transactionId} is null)
              or (${transactions.categoryId} is not null and ${categoryGuesses.outcome} = 'open')
            )`,
            sql`not exists (select 1 from transaction_parts pt
                where pt.transaction_id = "transactions"."id" and pt.deleted_at is null)`,
          ),
        )
        .orderBy(transactions.occurredAt, transactions.id);
      if (waiting.length === 0) return 0;

      const ids = new Map((await repo.listCategories()).map((c) => [c.slug, c.id]));
      const usable = new Set(ids.values());
      const idOf = (slug: string | null) => (slug === null ? null : (ids.get(slug) ?? null));
      const rules: GuessRules = {
        fromNote: (note, direction) => idOf(text.fromNote(note, direction)),
        fromMerchant: (name, upiId) => idOf(text.fromMerchant(name, upiId)),
        sureAfter: memory.sure_after,
      };
      const answers = await ownersAnswers();

      let changed = 0;
      for (const w of waiting) {
        const known = answers.get(`${w.root}:${w.direction}`);
        if (w.guessed !== null) {
          const agreed = known?.categoryId === w.guessed && known.count >= memory.sure_after;
          if (agreed && (await repo.settleGuess(w.id))) changed++;
          continue;
        }
        const upiIds: string[] = w.identifiersEnc
          ? JSON.parse(cipher.decrypt(w.identifiersEnc, PURPOSE.payeeIdentifiers))
          : [];
        const guess = guessCategory(
          {
            direction: w.direction,
            note: w.noteEnc ? cipher.decrypt(w.noteEnc, PURPOSE.note) : null,
            payee: w.nameEnc
              ? { name: cipher.decrypt(w.nameEnc, PURPOSE.payeeName), upiId: upiIds[0] ?? null }
              : null,
          },
          known,
          rules,
        );
        if (guess && usable.has(guess.categoryId) && (await repo.fileGuess(w.id, guess))) changed++;
      }
      return changed;
    },
  };
}
