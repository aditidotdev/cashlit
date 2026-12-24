import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../../src/db/client";
import { accounts, statementImports, statementLines } from "../../src/db/schema";
import { USER_A } from "./test-db";

/** One import with one line, matched to `transactionId` unless overridden. Needs synced accounts. */
export async function seedStatement(
  db: Db,
  line: Partial<typeof statementLines.$inferInsert> = {},
  file: Partial<typeof statementImports.$inferInsert> = {},
) {
  const [account] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.slug, "sbi_savings"));
  const accountId = account?.id as number;
  const [imported] = await db
    .insert(statementImports)
    .values({
      userId: USER_A.id,
      accountId,
      accountLast4Enc: "v1.x.x.x",
      periodStart: "2026-12-01",
      periodEnd: "2026-12-13",
      lastDayPartial: true,
      openingPaiseEnc: "v1.x.x.x",
      closingPaiseEnc: "v1.x.x.x",
      lineCount: 1,
      newLineCount: 1,
      ...file,
    })
    .returning();
  if (!imported) throw new Error("import not inserted");
  const [row] = await db
    .insert(statementLines)
    .values({
      userId: USER_A.id,
      importId: imported.id,
      accountId,
      lineKey: randomUUID(),
      txnDate: "2026-12-13",
      amountPaise: 25_000,
      direction: "debit",
      isHistory: false,
      state: "matched",
      ...line,
    })
    .returning();
  if (!row) throw new Error("line not inserted");
  return { imported, line: row };
}
