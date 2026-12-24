import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AppConfig, loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { auditLog, categories, payees, transactions } from "../src/db/schema";
import { periodBounds } from "../src/ledger/periods";
import {
  createLedgerRepo,
  LedgerError,
  type LedgerRepo,
  type NewTransaction,
} from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { ME, openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const IST = "Asia/Kolkata";

describe.skipIf(!testDbUrl)("ledger repository (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  const config: AppConfig = loadAppConfig();
  const catId: Record<string, number> = {};

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, config);
    for (const c of await db.select().from(categories)) catId[c.slug] = c.id;
  });

  const at = (isoUtc: string) => new Date(isoUtc);
  const base = (over: Partial<NewTransaction> = {}): NewTransaction => ({
    amountPaise: 25_000,
    direction: "debit",
    occurredAt: at("2026-12-13T04:30:00Z"),
    paymentMethod: "upi",
    ...over,
  });
  const auditRows = (entityId: string) =>
    db.select().from(auditLog).where(eq(auditLog.entityId, entityId)).orderBy(auditLog.id);
  const expectLedgerError = async (p: Promise<unknown>, code: string, field?: string) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LedgerError);
    expect((err as LedgerError).code).toBe(code);
    if (field) expect((err as LedgerError).field).toBe(field);
  };

  describe("create", () => {
    it("stores a transaction and returns a decrypted, joined view", async () => {
      const { created, transaction: t } = await repo.create(
        base({ categoryId: catId.eating_out, note: "masala chai", payeeName: "Tea Stall" }),
        "bot",
      );
      expect(created).toBe(true);
      expect(t).toMatchObject({
        amountPaise: 25_000,
        direction: "debit",
        paymentMethod: "upi",
        note: "masala chai",
        payeeName: "Tea Stall",
        status: "confirmed",
        source: "manual",
        deletedAt: null,
      });
      expect(t.category).toMatchObject({
        slug: "eating_out",
        name: "Eating out / Ordered",
        emoji: "🍕",
      });
      expect(t.account.slug).toBe("sbi_savings");
    });

    it("keeps the note and payee name encrypted in the database", async () => {
      const { transaction: t } = await repo.create(
        base({ note: "masala chai", payeeName: "Rohit" }),
        "bot",
      );
      const [row] = await db.select().from(transactions).where(eq(transactions.id, t.id));
      const [payee] = await db.select().from(payees);
      expect(row?.noteEnc).toMatch(/^v1\./);
      expect(row?.noteEnc).not.toContain("masala");
      expect(payee?.displayNameEnc).toMatch(/^v1\./);
      expect(payee?.displayNameEnc).not.toContain("Rohit");
      expect(payee?.nameHash).toBe(cipher.nameHash("rohit"));
    });

    it("is unconfirmed without a category", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      expect(t.category).toBeNull();
      expect(t.status).toBe("unconfirmed");
    });

    it("puts cash in the cash wallet and everything else in the bank account", async () => {
      expect(
        (await repo.create(base({ paymentMethod: "cash" }), "bot")).transaction.account.slug,
      ).toBe("cash");
      expect(
        (await repo.create(base({ paymentMethod: "card" }), "bot")).transaction.account.slug,
      ).toBe("sbi_savings");
    });

    it("is idempotent on clientRef: one row, one audit entry", async () => {
      const first = await repo.create(base({ clientRef: "tg:1:42", note: "tea" }), "bot");
      const second = await repo.create(base({ clientRef: "tg:1:42", amountPaise: 99_900 }), "bot");
      expect(second.created).toBe(false);
      expect(second.transaction.id).toBe(first.transaction.id);
      expect(second.transaction.amountPaise).toBe(25_000); // the original wins
      expect(await db.select().from(transactions)).toHaveLength(1);
      expect(await auditRows(first.transaction.id)).toHaveLength(1);
    });

    it("reuses a payee across spellings and keeps the first spelling", async () => {
      const a = await repo.create(base({ direction: "credit", payeeName: "Papa" }), "bot");
      const b = await repo.create(base({ direction: "credit", payeeName: "  papa " }), "bot");
      expect(await db.select().from(payees)).toHaveLength(1);
      expect(b.transaction.payeeName).toBe("Papa");
      expect(a.transaction.payeeName).toBe("Papa");
    });

    it("writes a create audit entry holding ciphertext, not plaintext", async () => {
      const { transaction: t } = await repo.create(base({ note: "masala chai" }), "bot");
      const [entry] = await auditRows(t.id);
      expect(entry).toMatchObject({
        action: "create",
        actor: "bot",
        entityType: "transaction",
        before: null,
      });
      expect(JSON.stringify(entry?.after)).toContain("v1.");
      expect(JSON.stringify(entry?.after)).not.toContain("masala");
    });

    it.each([
      ["zero amount", { amountPaise: 0 }, "amountPaise"],
      ["amount over the limit", { amountPaise: 100_000_001 }, "amountPaise"],
      ["fractional paise", { amountPaise: 10.5 }, "amountPaise"],
      ["unknown payment method", { paymentMethod: "crypto" }, "paymentMethod"],
      ["note too long", { note: "x".repeat(201) }, "note"],
      ["payee too long", { payeeName: "x".repeat(61) }, "payeeName"],
      ["date too far ahead", { occurredAt: new Date(Date.now() + 3 * 86_400_000) }, "occurredAt"],
      ["date before 2000", { occurredAt: at("1999-12-31T00:00:00Z") }, "occurredAt"],
      ["unknown category", { categoryId: 32_000 }, "categoryId"],
    ] as const)("rejects %s and stores nothing", async (_label, over, field) => {
      await expectLedgerError(
        repo.create(base(over as Partial<NewTransaction>), "bot"),
        "invalid",
        field,
      );
      expect(await db.select().from(transactions)).toHaveLength(0);
      expect(await db.select().from(auditLog)).toHaveLength(0);
    });

    it("rejects an income category on money going out", async () => {
      await expectLedgerError(
        repo.create(base({ categoryId: catId.salary }), "bot"),
        "invalid",
        "categoryKind",
      );
    });

    it("rejects an archived category", async () => {
      const without = structuredClone(config);
      without.categories.categories = without.categories.categories.filter(
        (c) => c.slug !== "travel",
      );
      await syncReferenceData(db, without);
      await expectLedgerError(
        repo.create(base({ categoryId: catId.travel }), "bot"),
        "invalid",
        "categoryId",
      );
    });
  });

  describe("update", () => {
    it("changes fields and records before/after in the audit log", async () => {
      const { transaction: t } = await repo.create(base({ note: "chai" }), "bot");
      const updated = await repo.update(t.id, { amountPaise: 30_000, note: "masala chai" }, "bot");
      expect(updated).toMatchObject({ amountPaise: 30_000, note: "masala chai" });
      const [, entry] = await auditRows(t.id);
      expect(entry?.action).toBe("update");
      expect((entry?.before as { amountPaise: number } | undefined)?.amountPaise).toBe(25_000);
      expect((entry?.after as { amountPaise: number } | undefined)?.amountPaise).toBe(30_000);
      expect(JSON.stringify(entry)).not.toContain("masala");
    });

    it("does not audit a patch that changes nothing", async () => {
      const { transaction: t } = await repo.create(base({ note: "chai" }), "bot");
      await repo.update(t.id, { amountPaise: 25_000, note: " chai ", paymentMethod: "upi" }, "bot");
      expect(await auditRows(t.id)).toHaveLength(1);
    });

    it("setting a category confirms the entry; clearing it unconfirms", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      expect((await repo.update(t.id, { categoryId: catId.groceries }, "bot")).status).toBe(
        "confirmed",
      );
      expect((await repo.update(t.id, { categoryId: null }, "bot")).status).toBe("unconfirmed");
    });

    it("changing the method moves the entry to the matching account", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      expect((await repo.update(t.id, { paymentMethod: "cash" }, "bot")).account.slug).toBe("cash");
    });

    it("flipping in/out clears a category of the wrong kind", async () => {
      const { transaction: t } = await repo.create(base({ categoryId: catId.eating_out }), "bot");
      const flipped = await repo.update(t.id, { direction: "credit" }, "bot");
      expect(flipped).toMatchObject({ direction: "credit", category: null, status: "unconfirmed" });
    });

    it("refuses to edit an undone entry, and unknown ids", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      await repo.softDelete(t.id, "bot");
      await expectLedgerError(repo.update(t.id, { amountPaise: 100 }, "bot"), "deleted");
      await expectLedgerError(
        repo.update("00000000-0000-4000-8000-000000000000", { amountPaise: 100 }, "bot"),
        "not_found",
      );
      await expectLedgerError(repo.update("not-a-uuid", { amountPaise: 100 }, "bot"), "not_found");
    });

    it("can set and clear the payee", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      expect((await repo.update(t.id, { payeeName: "Rohit" }, "bot")).payeeName).toBe("Rohit");
      expect((await repo.update(t.id, { payeeName: null }, "bot")).payeeName).toBeNull();
    });
  });

  describe("soft delete and restore", () => {
    it("undo hides the entry, restore brings it back; repeats are no-ops", async () => {
      const { transaction: t } = await repo.create(base(), "bot");
      const del = await repo.softDelete(t.id, "bot");
      expect(del.changed).toBe(true);
      expect(del.transaction.deletedAt).toBeInstanceOf(Date);
      expect((await repo.softDelete(t.id, "bot")).changed).toBe(false);
      expect((await repo.list()).items).toHaveLength(0);
      expect(await repo.get(t.id)).not.toBeNull(); // still there, just marked

      expect((await repo.restore(t.id, "bot")).changed).toBe(true);
      expect((await repo.restore(t.id, "bot")).changed).toBe(false);
      expect((await repo.list()).items).toHaveLength(1);
      expect((await auditRows(t.id)).map((r) => r.action)).toEqual(["create", "delete", "restore"]);
    });

    it("delete-all undo restores only that batch", async () => {
      const keep = await repo.create(base({ amountPaise: 100 }), "bot");
      const undoneEarlier = await repo.create(base({ amountPaise: 200 }), "bot");
      await repo.create(base({ amountPaise: 300 }), "bot");
      await repo.softDelete(undoneEarlier.transaction.id, "bot");

      const { batchId, count } = await repo.softDeleteAll("bot");
      expect(count).toBe(2);
      expect((await repo.list()).items).toHaveLength(0);

      expect((await repo.restoreAll(batchId, "bot")).count).toBe(2);
      const ids = (await repo.list()).items.map((t) => t.id);
      expect(ids).toHaveLength(2);
      expect(ids).toContain(keep.transaction.id);
      expect(ids).not.toContain(undoneEarlier.transaction.id); // stays undone
      expect((await repo.restoreAll(batchId, "bot")).count).toBe(0);

      const batchAudit = await auditRows(batchId);
      expect(batchAudit.map((r) => [r.action, (r.after as { count: number }).count])).toEqual([
        ["delete_all", 2],
        ["restore_all", 2],
      ]);
    });
  });

  describe("list", () => {
    it("pages newest first with a cursor", async () => {
      for (let i = 1; i <= 5; i++) {
        await repo.create(
          base({ amountPaise: i * 100, occurredAt: at(`2026-12-0${i}T06:00:00Z`) }),
          "bot",
        );
      }
      const p1 = await repo.list({ limit: 2 });
      const p2 = await repo.list({ limit: 2, cursor: p1.nextCursor as string });
      const p3 = await repo.list({ limit: 2, cursor: p2.nextCursor as string });
      expect([...p1.items, ...p2.items, ...p3.items].map((t) => t.amountPaise)).toEqual([
        500, 400, 300, 200, 100,
      ]);
      expect(p3.nextCursor).toBeNull();
    });

    it("filters by time range and rejects a forged cursor", async () => {
      await repo.create(base({ occurredAt: at("2026-12-01T06:00:00Z") }), "bot");
      await repo.create(base({ occurredAt: at("2026-12-10T06:00:00Z") }), "bot");
      const { items } = await repo.list({
        from: at("2026-12-05T00:00:00Z"),
        to: at("2026-12-31T00:00:00Z"),
      });
      expect(items).toHaveLength(1);
      await expectLedgerError(repo.list({ cursor: "bm90LWEtY3Vyc29y" }), "invalid", "cursor");
    });
  });

  describe("summary", () => {
    // "Now" is Sunday 13 Dec 2026, 10:00 IST.
    const now = at("2026-12-13T04:30:00Z");

    beforeEach(async () => {
      const rows: Partial<NewTransaction>[] = [
        // today (13 Dec IST)
        {
          amountPaise: 2_500,
          categoryId: catId.electricity,
          occurredAt: at("2026-12-13T03:00:00Z"),
        },
        {
          amountPaise: 34_000,
          categoryId: catId.subscriptions,
          occurredAt: at("2026-12-13T07:00:00Z"),
        },
        {
          amountPaise: 12_000,
          categoryId: catId.transport,
          occurredAt: at("2026-12-12T18:30:00Z"),
        }, // 00:00 IST, today
        { amountPaise: 45_000, occurredAt: at("2026-12-13T05:00:00Z") }, // uncategorised
        {
          amountPaise: 500_000,
          direction: "credit",
          categoryId: catId.gift_received,
          occurredAt: at("2026-12-13T06:00:00Z"),
        },
        // yesterday 23:59 IST (12 Dec 18:29 UTC): this week, not today
        {
          amountPaise: 9_000,
          categoryId: catId.mobile_internet,
          occurredAt: at("2026-12-12T18:29:00Z"),
        },
        // Monday 7 Dec: this week
        { amountPaise: 150_000, categoryId: catId.travel, occurredAt: at("2026-12-07T05:00:00Z") },
        // Sunday 6 Dec 23:00 IST: last week, this month
        { amountPaise: 7_000, categoryId: catId.medicines, occurredAt: at("2026-12-06T17:30:00Z") },
        // 30 Nov 23:59 IST: last month
        { amountPaise: 99_900, categoryId: catId.shopping, occurredAt: at("2026-11-30T18:29:00Z") },
      ];
      for (const r of rows) await repo.create(base(r), "bot");
      // An undone entry never counts.
      const undone = await repo.create(
        base({
          amountPaise: 1_000_000,
          categoryId: catId.electricity,
          occurredAt: at("2026-12-13T04:00:00Z"),
        }),
        "bot",
      );
      await repo.softDelete(undone.transaction.id, "bot");
    });

    const summary = (period: "today" | "week" | "month") =>
      repo.summary(periodBounds(period, now, IST, "monday"));

    it("today: rolls children up to their parent, keeps uncategorised separate", async () => {
      const s = await summary("today");
      expect(s.debit.totalPaise).toBe(2_500 + 34_000 + 12_000 + 45_000);
      expect(
        s.debit.byCategory.map((l) => [l.category?.slug ?? null, l.totalPaise, l.count]),
      ).toEqual([
        [null, 45_000, 1],
        ["bills", 36_500, 2],
        ["transport", 12_000, 1],
      ]);
      expect(s.credit).toMatchObject({ totalPaise: 500_000, count: 1 });
      expect(s.credit.byCategory[0]?.category?.slug).toBe("income");
      expect(s.count).toBe(5);
    });

    it("week (Mon 7 – Sun 13 Dec) adds yesterday and Monday", async () => {
      const s = await summary("week");
      expect(s.debit.totalPaise).toBe(93_500 + 9_000 + 150_000);
      expect(s.debit.byCategory.find((l) => l.category?.slug === "bills")?.totalPaise).toBe(
        36_500 + 9_000,
      );
    });

    it("month (December) adds last Sunday but not 30 Nov", async () => {
      const s = await summary("month");
      expect(s.debit.totalPaise).toBe(93_500 + 9_000 + 150_000 + 7_000);
      expect(s.debit.byCategory.some((l) => l.category?.slug === "shopping")).toBe(false);
      expect(s.debit.count).toBe(7);
    });

    it("transfers count as moved, never as spent or received", async () => {
      const before = await summary("today");
      const occurredAt = at("2026-12-13T04:00:00Z");
      const atm = { amountPaise: 200_000, categoryId: catId.cash_withdrawal, occurredAt };
      const back = {
        amountPaise: 50_000,
        direction: "credit" as const,
        categoryId: catId.own_account,
        occurredAt,
      };
      const { transaction } = await repo.create(base(atm), "bot");
      await repo.create(base(back), "bot");

      const s = await summary("today");
      expect([s.debit, s.credit]).toEqual([before.debit, before.credit]);
      expect(s.moved).toEqual({ totalPaise: 250_000, count: 2 });
      expect(s.count).toBe(before.count + 2);

      // Flipping in/out keeps a transfer category: it fits both.
      const flipped = await repo.update(transaction.id, { direction: "credit" }, "bot");
      expect(flipped.category?.slug).toBe("cash_withdrawal");
    });

    it("matches a plain SQL sum over the same bounds", async () => {
      const b = periodBounds("month", now, IST);
      const [check] = await db.execute<{ total: string }>(sql`
        select coalesce(sum(amount_paise), 0) as total from transactions
        where deleted_at is null and direction = 'debit'
          and occurred_at >= ${b.start.toISOString()}::timestamptz and occurred_at < ${b.end.toISOString()}::timestamptz
      `);
      expect((await repo.summary(b)).debit.totalPaise).toBe(Number(check?.total));
    });
  });
});
