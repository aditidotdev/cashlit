import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AppConfig, flattenCategories, loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { auditLog, categories, transactions } from "../src/db/schema";
import { createLedgerRepo, type LedgerRepo, type NewTransaction } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { ME, openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
const config = loadAppConfig();

/** The config as it was before: Food with two children, and Housing. */
function oldConfig(): AppConfig {
  const old = structuredClone(config);
  const groceries = { slug: "groceries", name: "Groceries", emoji: "🛒" };
  const chai = { slug: "chai_snacks", name: "Chai & snacks", emoji: "🍵" };
  const top = { emoji: "🍽️", kind: "expense" as const };
  old.categories.categories = [
    ...old.categories.categories.filter((c) => c.slug !== "groceries"),
    { ...top, slug: "food", name: "Food", children: [groceries, chai] },
    { ...top, slug: "housing", name: "Housing", children: [] },
  ];
  old.categories.moved = {};
  return old;
}

describe.skipIf(!testDbUrl)("moving entries out of removed categories (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  let db: Db;
  let repo: LedgerRepo;
  const catId: Record<string, number> = {};

  beforeAll(async () => {
    conn = await openTestDb();
    db = conn.db;
    repo = createLedgerRepo(db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(db);
    await syncReferenceData(db, oldConfig());
    for (const c of await db.select().from(categories)) catId[c.slug] = c.id;
  });

  const log = async (over: Partial<NewTransaction>) =>
    (
      await repo.create(
        {
          amountPaise: 50_000,
          direction: "debit",
          occurredAt: new Date("2026-12-01T06:00:00Z"),
          paymentMethod: "upi",
          ...over,
        },
        "bot",
      )
    ).transaction;
  const moves = () => db.select().from(auditLog).where(eq(auditLog.actor, "system"));

  it("moves plain, split and undone entries once, each with an audit row", async () => {
    const home = await log({ categoryId: catId.housing });
    const undone = await log({ categoryId: catId.chai_snacks });
    await repo.softDelete(undone.id, "bot");
    const split = await log({
      parts: [
        { amountPaise: 30_000, categoryId: catId.food as number, label: "food" },
        { amountPaise: 20_000, categoryId: null, label: "eyeliner" },
      ],
    });
    const kept = await log({ categoryId: catId.groceries });

    expect((await syncReferenceData(db, config)).movedEntries).toBe(3);

    expect(await repo.get(home.id)).toMatchObject({
      category: { slug: "other_expense" },
      status: "confirmed",
      amountPaise: 50_000,
    });
    expect((await repo.restore(undone.id, "bot")).transaction.category?.slug).toBe("eating_out");
    expect(await repo.get(split.id)).toMatchObject({
      category: null,
      status: "unconfirmed",
      parts: [
        { category: { slug: "eating_out" }, label: "food" },
        { category: null, label: "eyeliner" },
      ],
    });
    // Groceries only changed level, so its id and its entries stay.
    expect((await repo.get(kept.id))?.category).toMatchObject({
      id: catId.groceries,
      parentId: null,
    });

    const rows = await moves();
    expect(rows.map((r) => r.entityId).sort()).toEqual([home.id, undone.id, split.id].sort());
    expect(rows.find((r) => r.entityId === home.id)).toMatchObject({
      action: "update",
      before: { categoryId: catId.housing },
      after: { categoryId: catId.other_expense },
    });
    expect(rows.find((r) => r.entityId === split.id)).toMatchObject({
      before: { parts: [{ categoryId: catId.food }, {}] },
      after: { parts: [{ categoryId: catId.eating_out }, {}] },
    });

    expect((await syncReferenceData(db, config)).movedEntries).toBe(0);
    expect(await moves()).toHaveLength(3);
  });

  it("refuses a move to another kind and changes nothing", async () => {
    const home = await log({ categoryId: catId.housing });
    const bad = structuredClone(config);
    bad.categories.moved = { housing: "income" };
    await expect(syncReferenceData(db, bad)).rejects.toThrow(/expense is not income/);
    const [row] = await db.select().from(transactions).where(eq(transactions.id, home.id));
    expect(row?.categoryId).toBe(catId.housing);
    const [housing] = await db.select().from(categories).where(eq(categories.slug, "housing"));
    expect(housing?.archivedAt).toBeNull();
  });

  it("lists categories in config order, whatever their ids", async () => {
    await syncReferenceData(db, config);
    const slugs = (await repo.listCategories()).map((c) => c.slug);
    expect(slugs).toEqual(flattenCategories(config.categories).map((c) => c.slug));
    expect(slugs.slice(0, 2)).toEqual(["groceries", "eating_out"]);
  });
});
