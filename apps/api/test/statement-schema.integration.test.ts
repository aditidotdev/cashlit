import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import type { Db } from "../src/db/client";
import {
  accounts,
  auditLog,
  categories,
  notifications,
  reviewItems,
  statementImports,
  statementLines,
  transactions,
} from "../src/db/schema";
import { syncReferenceData } from "../src/ledger/sync";
import { seedStatement } from "./helpers/statements";
import { openTestDb, resetLedger, testDbUrl, USER_A } from "./helpers/test-db";

describe.skipIf(!testDbUrl)("statement tables (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let txId: string;

  async function newTransaction(): Promise<string> {
    const [account] = await db.select().from(accounts).where(eq(accounts.slug, "sbi_savings"));
    const [row] = await db
      .insert(transactions)
      .values({
        userId: USER_A.id,
        amountPaise: 25_000,
        direction: "debit",
        occurredAt: new Date("2026-12-13T06:30:00Z"),
        accountId: account?.id as number,
        paymentMethod: "upi",
        source: "manual",
        status: "confirmed",
      })
      .returning();
    return row?.id as string;
  }

  /** Postgres code and constraint (or message) of the error a statement raised. */
  async function refused(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
    } catch (err) {
      const c = (err as { cause?: { code: string; constraint_name?: string } }).cause;
      return c?.constraint_name ?? c?.code ?? "unknown";
    }
    return "accepted";
  }

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, loadAppConfig());
    txId = await newTransaction();
  });

  it("keeps calendar days as plain dates, whatever the time zone", async () => {
    const { imported, line } = await seedStatement(db, { transactionId: txId });
    expect(imported.periodStart).toBe("2026-12-01");
    expect(line.txnDate).toBe("2026-12-13");
  });

  it("never stores the same bank line twice", async () => {
    await seedStatement(db, { transactionId: txId, lineKey: "k" });
    const other = await newTransaction();
    expect(await refused(() => seedStatement(db, { transactionId: other, lineKey: "k" }))).toBe(
      "statement_lines_user_line_key_key",
    );
  });

  it("links an entry to one bank line only", async () => {
    await seedStatement(db, { transactionId: txId });
    expect(await refused(() => seedStatement(db, { transactionId: txId }))).toBe(
      "statement_lines_transaction_id_unique",
    );
  });

  it("a held line has details and no entry; any other line the opposite", async () => {
    const held = { state: "held", heldDetailsEnc: "v1.x.x.x" };
    expect(await refused(() => seedStatement(db, held))).toBe("accepted");
    expect(await refused(() => seedStatement(db, { ...held, transactionId: txId }))).toBe(
      "statement_lines_held_unlinked",
    );
    expect(await refused(() => seedStatement(db, { state: "held" }))).toBe(
      "statement_lines_held_details",
    );
    expect(await refused(() => seedStatement(db, { state: "added" }))).toBe(
      "statement_lines_held_unlinked",
    );
    expect(
      await refused(() => seedStatement(db, { transactionId: txId, heldDetailsEnc: "v1.x.x.x" })),
    ).toBe("statement_lines_held_details");
  });

  it("rejects a period that ends before it starts and impossible counts", async () => {
    const line = { transactionId: txId };
    expect(await refused(() => seedStatement(db, line, { periodEnd: "2026-11-30" }))).toBe(
      "statement_imports_period_order",
    );
    expect(await refused(() => seedStatement(db, line, { newLineCount: 2 }))).toBe(
      "statement_imports_counts",
    );
  });

  describe("review items", () => {
    const ask = (values: Partial<typeof reviewItems.$inferInsert>) =>
      refused(() =>
        db
          .insert(reviewItems)
          .values({ userId: USER_A.id, kind: "not_in_statement", transactionId: txId, ...values }),
      );
    const resolvedAt = new Date();

    it("allows one open question per entry, and a new one after an answer", async () => {
      expect(await ask({ resolution: "keep", resolvedAt })).toBe("accepted");
      expect(await ask({})).toBe("accepted");
      expect(await ask({})).toBe("review_items_open_transaction_idx");
    });

    it("needs a bank line exactly when asking about a match", async () => {
      const { line } = await seedStatement(db, { state: "held", heldDetailsEnc: "v1.x.x.x" });
      expect(await ask({ kind: "confirm_match" })).toBe("review_items_line_check");
      expect(await ask({ lineId: line.id })).toBe("review_items_line_check");
      expect(await ask({ kind: "confirm_match", lineId: line.id })).toBe("accepted");
    });

    it("accepts only answers that fit the question", async () => {
      expect(await ask({ resolution: "same", resolvedAt })).toBe("review_items_resolution_check");
      expect(await ask({ resolution: "cash" })).toBe("review_items_resolved_together");
      expect(await ask({ resolution: "obsolete", resolvedAt })).toBe("accepted");
    });
  });

  it("blocks hard DELETE on imports, lines and review items", async () => {
    const { imported, line } = await seedStatement(db, { transactionId: txId });
    await db
      .insert(reviewItems)
      .values({ userId: USER_A.id, kind: "not_in_statement", transactionId: txId });
    for (const run of [
      () => db.delete(reviewItems),
      () => db.delete(statementLines).where(eq(statementLines.id, line.id)),
      () => db.delete(statementImports).where(eq(statementImports.id, imported.id)),
    ]) {
      expect(await refused(run)).toBe("23001"); // restrict_violation
    }
  });

  it("queues a notification once per dedupe key", async () => {
    const add = () =>
      db
        .insert(notifications)
        .values({ userId: USER_A.id, kind: "statement_stale", dedupeKey: "k" });
    expect(await refused(add)).toBe("accepted");
    expect(await refused(add)).toBe("notifications_user_dedupe_key_key");
  });

  it("knows the new category kind and audit action", async () => {
    const transfer = { slug: "t", name: "T", emoji: "🔁", kind: "transfer" };
    expect(await refused(() => db.insert(categories).values(transfer))).toBe("accepted");
    const entry = {
      userId: USER_A.id,
      entityType: "statement_import",
      entityId: "x",
      action: "import",
    };
    expect(await refused(() => db.insert(auditLog).values({ ...entry, actor: "api" }))).toBe(
      "accepted",
    );
  });
});
