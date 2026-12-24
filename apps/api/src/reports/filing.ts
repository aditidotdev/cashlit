import { sql } from "drizzle-orm";
import type { Executor } from "../ledger/repo";

/** How well entries are filed without the owner (D-044). */
export interface FilingStats {
  /** Entries that arrived without a category. "250 chai" names its own, so it isn't one. */
  arrived: number;
  /** Of those, filed by code and not corrected by the owner. */
  filed: number;
  /** Everything the code guessed. */
  guessed: number;
  /** Of those, changed by the owner. */
  corrected: number;
}

/** Entries of these days, without the bank's lines from before the owner started logging. */
export async function filingStats(
  db: Executor,
  userId: string,
  { start, end }: { start: Date; end: Date },
): Promise<FilingStats> {
  // What an entry looked like when it arrived is in the audit log.
  const [row] = await db.execute<Record<keyof FilingStats, string>>(sql`
    select count(*) as arrived,
           count(*) filter (where g.outcome <> 'corrected') as filed,
           count(g.transaction_id) as guessed,
           count(*) filter (where g.outcome = 'corrected') as corrected
    from transactions t
    join audit_log a on a.user_id = t.user_id and a.entity_type = 'transaction'
      and a.entity_id = t.id::text and a.action = 'create'
    left join category_guesses g on g.transaction_id = t.id
    left join statement_lines l on l.transaction_id = t.id
    where t.user_id = ${userId}::uuid
      and t.deleted_at is null
      and t.occurred_at >= ${start.toISOString()}::timestamptz
      and t.occurred_at < ${end.toISOString()}::timestamptz
      and a.after ->> 'categoryId' is null
      and a.after -> 'parts' is null
      and l.is_history is not true
  `);
  return {
    arrived: Number(row?.arrived ?? 0),
    filed: Number(row?.filed ?? 0),
    guessed: Number(row?.guessed ?? 0),
    corrected: Number(row?.corrected ?? 0),
  };
}
