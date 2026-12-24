import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AppConfig, flattenCategories, loadAppConfig } from "../src/config";
import type { Db } from "../src/db/client";
import { accounts, auditLog, categories, transactions } from "../src/db/schema";
import { syncReferenceData } from "../src/ledger/sync";
import { assertTestDatabase, openTestDb, resetLedger, testDbUrl, USER_A } from "./helpers/test-db";

describe("assertTestDatabase", () => {
  it("accepts only databases whose name ends in _test", () => {
    expect(() => assertTestDatabase("postgres://u:p@127.0.0.1:5432/cashlit_test")).not.toThrow();
    expect(() => assertTestDatabase("postgres://u:p@127.0.0.1:5432/cashlit")).toThrow(/refusing/);
    expect(() => assertTestDatabase("postgres://u:p@127.0.0.1:5432/cashlit_test_x")).toThrow();
  });
});

describe.skipIf(!testDbUrl)("ledger schema and reference sync (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  const config = loadAppConfig();

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => resetLedger(db));

  /** A deep copy of the real config that tests can change freely. */
  const cloneConfig = (): AppConfig => structuredClone(config);

  const categoryBySlug = async (slug: string) =>
    (await db.select().from(categories).where(eq(categories.slug, slug)))[0];

  /** A minimal valid transaction row (needs synced accounts). */
  async function insertTransaction(overrides: Partial<typeof transactions.$inferInsert> = {}) {
    const [account] = await db.select({ id: accounts.id }).from(accounts).limit(1);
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
        ...overrides,
      })
      .returning();
    return row;
  }

  /** Runs a statement and returns the Postgres error it raised (or undefined). */
  async function pgError(
    run: () => Promise<unknown>,
  ): Promise<{ code?: string; message: string } | undefined> {
    try {
      await run();
      return undefined;
    } catch (err) {
      // drizzle wraps the driver error; the Postgres code is on `cause`.
      const e = err as { cause?: { code?: string; message: string }; message: string };
      return e.cause ?? e;
    }
  }

  describe("syncReferenceData", () => {
    it("inserts every category from config with the right parents and kinds", async () => {
      const result = await syncReferenceData(db, config);
      const expected = flattenCategories(config.categories).length; // 14 top-level + 11 children
      expect(expected).toBe(25);
      expect(result.categories).toEqual({ inserted: expected, updated: 0, archived: 0 });
      expect(await db.select().from(categories)).toHaveLength(expected);
      expect(result.accounts).toEqual({ inserted: 2, updated: 0, archived: 0 });

      const bills = await categoryBySlug("bills");
      const internet = await categoryBySlug("mobile_internet");
      const salary = await categoryBySlug("salary");
      expect(bills).toMatchObject({ parentId: null, kind: "expense", emoji: "🧾" });
      expect(internet).toMatchObject({
        parentId: bills?.id,
        kind: "expense",
        name: "Mobile & internet",
      });
      expect(salary?.kind).toBe("income");
      // ids fit Telegram's 64-byte button data with room to spare
      const [{ maxId } = { maxId: 0 }] = await db
        .select({ maxId: sql<number>`max(${categories.id})` })
        .from(categories);
      expect(maxId).toBeLessThan(1000);
    });

    it("changes nothing when run a second time", async () => {
      await syncReferenceData(db, config);
      const before = await db.select().from(categories).orderBy(categories.id);
      const again = await syncReferenceData(db, config);
      expect(again.categories).toEqual({ inserted: 0, updated: 0, archived: 0 });
      expect(again.accounts).toEqual({ inserted: 0, updated: 0, archived: 0 });
      expect(await db.select().from(categories).orderBy(categories.id)).toEqual(before);
    });

    it("updates a renamed category in place, keeping its id", async () => {
      await syncReferenceData(db, config);
      const idBefore = (await categoryBySlug("eating_out"))?.id;
      const changed = cloneConfig();
      const eatingOut = changed.categories.categories.find((c) => c.slug === "eating_out");
      if (eatingOut) eatingOut.name = "Food & drinks";
      const result = await syncReferenceData(db, changed);
      expect(result.categories).toEqual({ inserted: 0, updated: 1, archived: 0 });
      expect(await categoryBySlug("eating_out")).toMatchObject({
        id: idBefore,
        name: "Food & drinks",
      });
    });

    it("archives a category removed from config and restores it when it returns", async () => {
      await syncReferenceData(db, config);
      const without = cloneConfig();
      without.categories.categories = without.categories.categories.filter(
        (c) => c.slug !== "travel",
      );
      expect((await syncReferenceData(db, without)).categories.archived).toBe(1);
      expect((await categoryBySlug("travel"))?.archivedAt).toBeInstanceOf(Date);

      expect((await syncReferenceData(db, config)).categories).toEqual({
        inserted: 0,
        updated: 1,
        archived: 0,
      });
      expect((await categoryBySlug("travel"))?.archivedAt).toBeNull();
    });

    it("syncs accounts with their types", async () => {
      await syncReferenceData(db, config);
      const rows = await db.select().from(accounts).orderBy(accounts.slug);
      expect(rows.map((r) => [r.slug, r.type, r.label])).toEqual([
        ["cash", "cash", "Cash wallet"],
        ["sbi_savings", "bank", "SBI savings"],
      ]);
    });
  });

  describe("constraints and guards", () => {
    beforeEach(async () => {
      await syncReferenceData(db, config);
    });

    it("accepts a valid transaction with defaults filled in", async () => {
      const row = await insertTransaction();
      expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row?.deletedAt).toBeNull();
    });

    it.each([0, -100])("rejects amount_paise = %i", async (amountPaise) => {
      const err = await pgError(() => insertTransaction({ amountPaise }));
      expect(err?.message).toMatch(/transactions_amount_positive/);
    });

    it("rejects the same client_ref twice", async () => {
      await insertTransaction({ clientRef: "tg:1:100" });
      const err = await pgError(() => insertTransaction({ clientRef: "tg:1:100" }));
      expect(err?.code).toBe("23505"); // unique_violation
    });

    it("rejects deleted_batch without deleted_at", async () => {
      const err = await pgError(() =>
        insertTransaction({ deletedBatch: "00000000-0000-4000-8000-000000000001" }),
      );
      expect(err?.message).toMatch(/transactions_batch_needs_deleted_at/);
    });

    it("blocks hard DELETE on transactions, categories and accounts", async () => {
      const row = await insertTransaction();
      for (const run of [
        () => db.delete(transactions).where(eq(transactions.id, row?.id as string)),
        () => db.delete(categories).where(eq(categories.slug, "travel")),
        () => db.delete(accounts).where(eq(accounts.slug, "cash")),
      ]) {
        const err = await pgError(run);
        expect(err?.code).toBe("23001"); // restrict_violation
        expect(err?.message).toMatch(/is not allowed/);
      }
      expect(await db.select().from(transactions)).toHaveLength(1);
    });

    it("keeps the audit log append-only", async () => {
      const [entry] = await db
        .insert(auditLog)
        .values({
          userId: USER_A.id,
          entityType: "transaction",
          entityId: "x",
          action: "create",
          actor: "api",
        })
        .returning();
      const update = await pgError(() =>
        db
          .update(auditLog)
          .set({ actor: "bot" })
          .where(eq(auditLog.id, entry?.id as number)),
      );
      const del = await pgError(() =>
        db.delete(auditLog).where(eq(auditLog.id, entry?.id as number)),
      );
      expect(update?.code).toBe("23001");
      expect(del?.code).toBe("23001");
    });

    it("rejects unknown audit actions and actors", async () => {
      const err = await pgError(() =>
        db.insert(auditLog).values({
          userId: USER_A.id,
          entityType: "transaction",
          entityId: "x",
          action: "purge",
          actor: "api",
        }),
      );
      expect(err?.message).toMatch(/audit_log_action_check/);
    });
  });
});
