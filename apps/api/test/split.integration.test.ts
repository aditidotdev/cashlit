import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import {
  auditLog,
  categories,
  reviewItems,
  transactionParts,
  transactions,
} from "../src/db/schema";
import { buildCsv } from "../src/ledger/export";
import { periodBounds } from "../src/ledger/periods";
import {
  createLedgerRepo,
  type LedgerRepo,
  type NewPart,
  type NewTransaction,
} from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createReconciler, type Reconciler, type StatementInput } from "../src/reconcile";
import { createReconcileQueries, type ReconcileQueries } from "../src/reconcile/queries";
import { bankAccount } from "./helpers/bank-file";
import { openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const config = loadAppConfig();
const now = new Date("2026-11-30T06:00:00Z");
const on = (day: number) => new Date(Date.UTC(2026, 10, day, 9, 30));

describe.skipIf(!testDbUrl)("split payments (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  let reconciler: Reconciler;
  let queries: ReconcileQueries;
  const catId: Record<string, number> = {};

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config);
    reconciler = createReconciler(db, cipher, config);
    queries = createReconcileQueries(db, cipher, config);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, config);
    for (const c of await db.select().from(categories)) catId[c.slug] = c.id;
  });

  const part = (rupees: number, slug: string | null, label: string | null = slug): NewPart => ({
    amountPaise: rupees * 100,
    categoryId: slug === null ? null : (catId[slug] as number),
    label,
  });
  const blinkit = () => [part(300, "eating_out", "food"), part(200, "personal_care", "makeup")];
  const log = async (day: number, rupees: number, over: Partial<NewTransaction> = {}) =>
    (
      await repo.create(
        {
          amountPaise: rupees * 100,
          direction: "debit",
          occurredAt: on(day),
          paymentMethod: "upi",
          ...over,
        },
        "bot",
      )
    ).transaction;
  const order = (day = 5) => log(day, 500, { parts: blinkit(), note: "blinkit" });
  const month = () => repo.summary(periodBounds("month", now, "Asia/Kolkata"));
  const spentOn = async () =>
    Object.fromEntries(
      (await month()).debit.byCategory.map((l) => [l.category?.slug ?? null, l.totalPaise]),
    );
  const activeParts = (id: string) =>
    db
      .select()
      .from(transactionParts)
      .where(and(eq(transactionParts.transactionId, id), isNull(transactionParts.deletedAt)));
  const shape = [
    { position: 1, amountPaise: 30_000, category: { slug: "eating_out" }, label: "food" },
    { position: 2, amountPaise: 20_000, category: { slug: "personal_care" }, label: "makeup" },
  ];

  describe("ledger", () => {
    it("is one entry of the full amount, with its parts", async () => {
      const t = await order();
      expect(t).toMatchObject({
        amountPaise: 50_000,
        category: null,
        status: "confirmed",
        note: "blinkit",
        parts: shape,
      });
      expect((await repo.list()).items).toMatchObject([{ parts: shape }]);
    });

    it("counts each part in its category, but the payment once", async () => {
      await order();
      await log(6, 50, { categoryId: catId.eating_out as number });
      const s = await month();
      expect(await spentOn()).toEqual({ eating_out: 35_000, personal_care: 20_000 });
      expect(s.debit).toMatchObject({ totalPaise: 55_000, count: 2 });
      expect(s.count).toBe(2);
    });

    it("keeps labels encrypted, in the audit log too", async () => {
      const t = await order();
      const [, makeup] = await activeParts(t.id);
      expect(makeup?.noteEnc).toMatch(/^v1\./);
      const [row] = await db.select().from(auditLog).where(eq(auditLog.entityId, t.id));
      expect(JSON.stringify(row)).not.toContain("makeup");
      expect(row?.after).toMatchObject({ parts: [{ position: 1 }, { position: 2 }] });
    });

    it("refuses parts that don't fit", async () => {
      const refuse = (over: Partial<NewTransaction>, field: string) =>
        expect(log(5, 500, over)).rejects.toMatchObject({ code: "invalid", field });
      await refuse(
        { parts: [part(300, "eating_out", "food"), part(180, "personal_care")] },
        "parts",
      );
      await refuse({ parts: [part(500, "eating_out", "food")] }, "parts");
      await refuse({ parts: blinkit(), direction: "credit" }, "parts");
      await refuse({ parts: blinkit(), categoryId: catId.eating_out as number }, "parts");
      await refuse(
        { parts: [part(300, "eating_out", "food"), part(200, "salary")] },
        "categoryKind",
      );
      await refuse(
        { parts: [part(300, "eating_out", "food"), part(200, "cash_withdrawal")] },
        "categoryKind",
      );
      expect(await repo.countActive()).toBe(0);
    });

    it("is unconfirmed until every part has a category", async () => {
      const t = await log(5, 500, {
        parts: [part(300, "eating_out", "food"), part(200, null, "eyeliner")],
      });
      expect(t.status).toBe("unconfirmed");
      const filed = await repo.update(
        t.id,
        { partCategory: { position: 2, categoryId: catId.personal_care as number } },
        "bot",
      );
      expect(filed).toMatchObject({
        status: "confirmed",
        parts: [{}, { label: "eyeliner", category: { slug: "personal_care" } }],
      });
      await expect(
        repo.update(t.id, { partCategory: { position: 3, categoryId: 1 } }, "bot"),
      ).rejects.toMatchObject({ code: "invalid", field: "part" });
    });

    it("can be split later, split differently, and put back together", async () => {
      const t = await log(5, 500, { categoryId: catId.groceries as number });
      const split = await repo.update(t.id, { parts: blinkit() }, "bot");
      expect(split).toMatchObject({ category: null, parts: shape });

      await repo.update(
        t.id,
        { parts: [part(100, "eating_out", "food"), part(400, "shopping")] },
        "bot",
      );
      expect(await spentOn()).toEqual({ eating_out: 10_000, shopping: 40_000 });
      const joined = await repo.update(t.id, { parts: null }, "bot");
      expect(joined).toMatchObject({ parts: [], category: null, status: "unconfirmed" });

      // Nothing is lost: old parts stay, soft-deleted, and the audit log has both sides.
      expect(await db.select().from(transactionParts)).toHaveLength(4);
      const history = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.entityId, t.id))
        .orderBy(auditLog.id);
      expect(
        history
          .slice(1)
          .map(({ before, after }) => [before, after].map((x) => (x as { parts: unknown }).parts)),
      ).toMatchObject([
        [[], [{}, {}]],
        [
          [{}, {}],
          [{ amountPaise: 10_000 }, { amountPaise: 40_000 }],
        ],
        [[{}, {}], []],
      ]);
    });

    it("won't change what the parts depend on", async () => {
      const t = await order();
      for (const patch of [
        { amountPaise: 60_000 },
        { direction: "credit" as const },
        { categoryId: catId.eating_out as number },
        { categoryId: null },
      ]) {
        await expect(repo.update(t.id, patch, "bot")).rejects.toMatchObject({ code: "split" });
      }
      const ok = await repo.update(t.id, { note: "late night", paymentMethod: "card" }, "bot");
      expect(ok).toMatchObject({ note: "late night", paymentMethod: "card", parts: shape });
    });

    it("undo, restore and /delete_all take the parts along", async () => {
      const t = await order();
      await repo.softDelete(t.id, "bot");
      expect(await spentOn()).toEqual({});
      expect((await repo.restore(t.id, "bot")).transaction.parts).toMatchObject(shape);
      const { batchId } = await repo.softDeleteAll("bot");
      expect(await spentOn()).toEqual({});
      await repo.restoreAll(batchId, "bot");
      expect(await spentOn()).toEqual({ eating_out: 30_000, personal_care: 20_000 });
    });

    it("the CSV has a row per part, and its amounts add up to the ledger's", async () => {
      await order();
      await log(6, 50);
      const csv = buildCsv(await repo.exportRows(), await repo.listCategories());
      const rows = csv.trim().split("\r\n").slice(1);
      expect(rows.map((r) => r.split(",").filter((_, i) => [1, 3, 8, 13].includes(i)))).toEqual([
        ["300.00", "Eating out / Ordered", "blinkit · food", "1/2"],
        ["200.00", "Personal care", "blinkit · makeup", "2/2"],
        ["50.00", "", "", ""],
      ]);
    });
  });

  describe("database guards", () => {
    const refused = (run: () => Promise<unknown>) =>
      run().then(
        () => "accepted",
        (err: { cause?: { code: string; constraint_name?: string } }) =>
          err.cause?.constraint_name ?? err.cause?.code,
      );
    // A deferred trigger fires at commit, outside drizzle's query wrapper.
    const atCommit = (run: () => Promise<unknown>) =>
      run().then(
        () => "accepted",
        (err: { constraint_name?: string; cause?: { constraint_name?: string } }) =>
          err.constraint_name ?? err.cause?.constraint_name,
      );

    it("parts must fit the entry", async () => {
      const t = await order();
      const FIT = "transaction_parts_fit_entry";
      const entry = (set: object) => () =>
        db.update(transactions).set(set).where(eq(transactions.id, t.id));
      expect(await atCommit(entry({ amountPaise: 60_000 }))).toBe(FIT);
      expect(await atCommit(entry({ categoryId: catId.eating_out }))).toBe(FIT);
      expect(await atCommit(entry({ direction: "credit" }))).toBe(FIT);
      expect(await atCommit(() => db.update(transactionParts).set({ amountPaise: 1 }))).toBe(FIT);
      const plain = await log(6, 100);
      expect(
        await atCommit(() =>
          db
            .insert(transactionParts)
            .values({ transactionId: plain.id, position: 1, amountPaise: 10_000 }),
        ),
      ).toBe(FIT);
      expect((await repo.get(t.id))?.parts).toMatchObject(shape);
    });

    it("parts are never hard-deleted", async () => {
      await order();
      expect(await refused(() => db.delete(transactionParts))).toBe("23001");
    });
  });

  describe("bank statement", () => {
    const load = (s: StatementInput) => reconciler.importStatement(s, "script", { now });
    const file = (day = "05") =>
      bankAccount([[`2026-11-${day}`, -500, { payee: "BLINKIT", refNo: "612345678901" }]]).file(
        "2026-11-01",
        "2026-11-20",
      );
    const open = () => db.select().from(reviewItems).where(isNull(reviewItems.resolvedAt));

    it("the combined line links to the split order, which keeps its parts", async () => {
      const t = await order();
      expect((await load(file())).counts).toMatchObject({ matched: 1, added: 0, missing: 0 });
      expect(await repo.get(t.id)).toMatchObject({
        parts: shape,
        refNo: "612345678901",
        payeeName: "BLINKIT",
      });
      expect(await spentOn()).toEqual({ eating_out: 30_000, personal_care: 20_000 });
      expect(await queries.nextReview()).toEqual({ remaining: 0, card: null });
    });

    it("2 days apart it asks first; 'same' keeps the parts", async () => {
      const t = await order(7);
      expect((await load(file())).counts).toMatchObject({ held: 1, added: 0 });
      expect((await queries.nextReview()).card).toMatchObject({
        type: "confirm_match",
        transaction: { parts: shape },
      });
      const [item] = await open();
      await reconciler.resolve(item?.id as string, "same", "bot");
      expect((await repo.get(t.id))?.parts).toMatchObject(shape);
      expect((await month()).debit).toMatchObject({ totalPaise: 50_000, count: 1 });
    });

    it("an order that was never logged can be split afterwards", async () => {
      await log(1, 10, { categoryId: catId.eating_out as number, paymentMethod: "cash" });
      await load(file());
      const { card } = await queries.nextReview();
      expect(card).toMatchObject({ type: "needs_category", transaction: { amountPaise: 50_000 } });
      const id = card?.transaction.id as string;

      await repo.update(
        id,
        { parts: [part(300, "eating_out", "food"), part(200, null, "makeup")] },
        "bot",
      );
      expect((await queries.nextReview()).card).toMatchObject({ transaction: { id } }); // one part left
      await repo.update(id, { parts: blinkit() }, "bot");
      expect((await queries.nextReview()).card).toBeNull();

      expect((await load(file())).counts).toMatchObject({ known: 1, added: 0 });
      expect((await repo.get(id))?.parts).toMatchObject(shape);
    });

    it("logging a split order after the import replaces the import's copy", async () => {
      await log(1, 10, { paymentMethod: "cash", categoryId: catId.eating_out as number });
      await load(file());
      const t = await order();
      expect(await reconciler.settle()).toBe(1);
      expect((await repo.get(t.id))?.parts).toMatchObject(shape);
      expect((await month()).debit.totalPaise).toBe(51_000);
    });

    it("a split made on the import's copy moves to an entry logged later", async () => {
      await log(1, 10, { paymentMethod: "cash", categoryId: catId.eating_out as number });
      await load(file());
      const copy = (await queries.nextReview()).card?.transaction.id as string;
      await repo.update(copy, { parts: blinkit() }, "bot");
      const t = await log(5, 500, { note: "blinkit" });
      expect(await reconciler.settle()).toBe(1);
      expect(await repo.get(t.id)).toMatchObject({ parts: shape, note: "blinkit" });
      expect((await repo.get(copy))?.deletedAt).not.toBeNull();
      expect(await spentOn()).toEqual({ eating_out: 31_000, personal_care: 20_000 });
    });
  });

  it("has a schema version for it", async () => {
    const [row] = await db.execute(sql`select value from app_meta where key = 'schema_version'`);
    expect(row).toEqual({ value: "4" });
  });
});
