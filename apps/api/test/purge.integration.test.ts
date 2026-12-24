import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import {
  bills,
  budgets,
  categories,
  ingestionIssues,
  notifications,
  reviewItems,
} from "../src/db/schema";
import { databaseName, ledgerCounts, purgeLedger } from "../src/ledger/purge";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createSettingsRepo } from "../src/settings";
import { seedStatement } from "./helpers/statements";
import { ME, openTestDb, resetLedger, testDbUrl, USER_A } from "./helpers/test-db";

describe("databaseName", () => {
  it("reads the name from the URL", () => {
    expect(databaseName("postgres://u:p@127.0.0.1:5432/cashlit")).toBe("cashlit");
    expect(databaseName("postgres://u:p@h/cashlit_test?sslmode=disable")).toBe("cashlit_test");
  });
});

describe.skipIf(!testDbUrl)("purge (Postgres)", () => {
  const config = loadAppConfig();
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  let conn: { db: Db; close: () => Promise<void> };

  beforeAll(async () => {
    conn = await openTestDb();
  });
  afterAll(async () => {
    await conn?.close();
  });
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
  });

  it("counts, then empties ledger, payees, statements, audit and settings but keeps categories", async () => {
    const repo = createLedgerRepo(conn.db, cipher, config, ME);
    const { transaction } = await repo.create(
      {
        amountPaise: 25_000,
        direction: "debit",
        occurredAt: new Date(),
        paymentMethod: "upi",
        payeeName: "Ramesh",
        note: "chai",
        parts: [
          { amountPaise: 20_000, categoryId: null, label: "chai" },
          { amountPaise: 5_000, categoryId: null, label: "soap" },
        ],
      },
      "api",
    );
    await createSettingsRepo(conn.db, cipher, ME).setExportEmail("a@b.in", "bot");

    const { line } = await seedStatement(conn.db, { transactionId: transaction.id });
    await conn.db.insert(reviewItems).values({
      userId: USER_A.id,
      kind: "confirm_match",
      transactionId: transaction.id,
      lineId: line.id,
    });
    await conn.db.insert(ingestionIssues).values({
      userId: USER_A.id,
      source: "screenshot",
      reason: "unreadable",
      contentKey: "x",
      fieldsEnc: "v1.x.x.x",
    });
    await conn.db
      .insert(notifications)
      .values({ userId: USER_A.id, kind: "statement_stale", dedupeKey: "x" });
    await conn.db
      .insert(bills)
      .values({ userId: USER_A.id, nameEnc: "v1.x.x.x", day: 5, noticeDays: 1 });
    const [top] = await conn.db.select().from(categories).where(eq(categories.slug, "eating_out"));
    await conn.db
      .insert(budgets)
      .values({ userId: USER_A.id, categoryId: top?.id as number, amountPaise: 100 });

    expect(await ledgerCounts(conn.db)).toEqual({
      transactions: 1,
      transaction_parts: 2,
      category_guesses: 0,
      payees: 1,
      statement_imports: 1,
      statement_lines: 1,
      review_items: 1,
      ingestion_issues: 1,
      notifications: 1,
      audit_log: 2,
      user_settings: 1,
      budgets: 1,
      bills: 1,
    });
    await purgeLedger(conn.db);
    expect(await ledgerCounts(conn.db)).toEqual({
      transactions: 0,
      transaction_parts: 0,
      category_guesses: 0,
      payees: 0,
      statement_imports: 0,
      statement_lines: 0,
      review_items: 0,
      ingestion_issues: 0,
      notifications: 0,
      audit_log: 0,
      user_settings: 0,
      budgets: 0,
      bills: 0,
    });
    expect((await repo.listCategories()).length).toBeGreaterThan(0);
  });
});
