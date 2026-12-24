import { sql } from "drizzle-orm";
import type { Db } from "../db/client";

/**
 * The only real delete in Cashlit (D-024): empties the ledger, imported bank
 * statements, the audit trail, settings, budgets and bills, of every user.
 * Categories and accounts stay (they come from config), and so do the users.
 * Used only by the laptop script `npm run db:purge`, never by the API or bot.
 */

export const PURGED_TABLES = [
  "transactions",
  "transaction_parts",
  "category_guesses",
  "payees",
  "statement_imports",
  "statement_lines",
  "review_items",
  "ingestion_issues",
  "notifications",
  "audit_log",
  "user_settings",
  "budgets",
  "bills",
] as const;
export type LedgerCounts = Record<(typeof PURGED_TABLES)[number], number>;

export async function ledgerCounts(db: Db): Promise<LedgerCounts> {
  const counts = PURGED_TABLES.map((t) => `(select count(*) from ${t}) as ${t}`).join(", ");
  const [row] = await db.execute<Record<string, string>>(sql.raw(`select ${counts}`));
  return Object.fromEntries(PURGED_TABLES.map((t) => [t, Number(row?.[t] ?? 0)])) as LedgerCounts;
}

/** TRUNCATE is allowed by the no-delete triggers (they guard DELETE only). */
export async function purgeLedger(db: Db): Promise<void> {
  await db.execute(sql.raw(`truncate table ${PURGED_TABLES.join(", ")} restart identity`));
}

/** The database name in a postgres:// URL (what the user must type to confirm). */
export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}
