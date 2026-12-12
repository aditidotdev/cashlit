import { sql } from "drizzle-orm";
import type { Db } from "../db/client";

/**
 * The only real delete in Cashlit (D-024): empties the ledger, its audit trail
 * and settings. Categories and accounts stay (they come from config).
 * Used only by the laptop script `npm run db:purge`, never by the API or bot.
 */

export const PURGED_TABLES = ["transactions", "payees", "audit_log", "user_settings"] as const;
export type LedgerCounts = Record<(typeof PURGED_TABLES)[number], number>;

export async function ledgerCounts(db: Db): Promise<LedgerCounts> {
  const [row] = await db.execute<Record<string, string>>(sql`
    select
      (select count(*) from transactions) as transactions,
      (select count(*) from payees) as payees,
      (select count(*) from audit_log) as audit_log,
      (select count(*) from user_settings) as user_settings
  `);
  return Object.fromEntries(PURGED_TABLES.map((t) => [t, Number(row?.[t] ?? 0)])) as LedgerCounts;
}

/** TRUNCATE is allowed by the no-delete triggers (they guard DELETE only). */
export async function purgeLedger(db: Db): Promise<void> {
  await db.execute(
    sql`truncate table transactions, payees, audit_log, user_settings restart identity`,
  );
}

/** The database name in a postgres:// URL (what the user must type to confirm). */
export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}
