import { createLogger } from "@cashlit/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { type AppConfig, loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { auditLog, bills, categories } from "../src/db/schema";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createPlansRepo, type NewBill, type PlansRepo } from "../src/plans";
import {
  fakeExportDeps,
  fakeIngestDeps,
  fakeLedgerDeps,
  fakeNotificationDeps,
  fakeReconcileDeps,
  fakeUsers,
  USER_HEADER,
} from "./helpers/fake-ledger";
import { ME, openTestDb, resetLedger, testDbUrl, USER_A } from "./helpers/test-db";

const NOW = new Date("2026-11-20T12:00:00+05:30");
const TOKEN = "t".repeat(64);

describe.skipIf(!testDbUrl)("budgets and bills set in the chat (Postgres)", () => {
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  const config: AppConfig = {
    ...loadAppConfig(),
    budgets: { monthly_paise: { eating_out: 300_000, nowhere: 5 } },
    bills: {
      bills: { rent: { name: "Rent", day: 5, notice_days: 2, amount_paise: 1_500_000 } },
    },
  };
  let conn: { db: Db; close: () => Promise<void> };
  let plans: PlansRepo;
  const catId: Record<string, number> = {};
  const rent: NewBill = { name: " Rent ", day: 5, noticeDays: 2, amountPaise: null, months: null };

  beforeAll(async () => {
    conn = await openTestDb();
    plans = createPlansRepo(conn.db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
    for (const c of await conn.db.select().from(categories)) catId[c.slug] = c.id;
  });

  const audits = (entityType: string) =>
    conn.db
      .select({ action: auditLog.action, actor: auditLog.actor })
      .from(auditLog)
      .where(eq(auditLog.entityType, entityType));

  describe("budgets", () => {
    it("are set, changed, removed and set again, each change audited", async () => {
      const id = catId.eating_out as number;
      await plans.setBudget(id, 100_000, "bot");
      await plans.setBudget(id, 200_000, "bot");
      expect(await plans.listBudgets()).toMatchObject([
        { category: { slug: "eating_out" }, amountPaise: 200_000 },
      ]);
      expect(await plans.removeBudget(id, "bot")).toBe(true);
      expect(await plans.removeBudget(id, "bot")).toBe(false);
      expect(await plans.listBudgets()).toEqual([]);
      await plans.setBudget(id, 50_000, "bot");
      expect(await plans.listBudgets()).toMatchObject([{ amountPaise: 50_000 }]);
      expect((await audits("budget")).map((a) => a.action)).toEqual([
        "create",
        "update",
        "delete",
        "restore",
      ]);
    });

    it("only for top-level spending categories, and sensible amounts", async () => {
      for (const slug of ["electricity", "salary"]) {
        await expect(plans.setBudget(catId[slug] as number, 100, "bot")).rejects.toMatchObject({
          code: "invalid",
          field: "categoryId",
        });
      }
      await expect(plans.setBudget(9_999, 100, "bot")).rejects.toMatchObject({ code: "invalid" });
      for (const paise of [0, -5, 1.5, config.ledger.limits.max_amount_paise + 1]) {
        await expect(
          plans.setBudget(catId.eating_out as number, paise, "bot"),
        ).rejects.toMatchObject({ field: "amountPaise" });
      }
    });

    it("are never hard-deleted", async () => {
      await plans.setBudget(catId.eating_out as number, 100, "bot");
      await expect(conn.db.execute(sql`delete from budgets`)).rejects.toThrow();
    });
  });

  describe("bills", () => {
    it("keep the name encrypted, and are listed by day", async () => {
      await plans.addBill({ ...rent, day: 20, name: "Phone" }, "bot");
      const added = await plans.addBill({ ...rent, months: [10, 4, 4] }, "bot");
      expect(added).toMatchObject({ name: "Rent", months: [4, 10] });
      expect((await plans.listBills()).map((b) => b.name)).toEqual(["Rent", "Phone"]);
      const rows = await conn.db.select().from(bills);
      expect(JSON.stringify(rows)).not.toMatch(/Rent|Phone/);
      expect(JSON.stringify(await conn.db.select().from(auditLog))).not.toMatch(/Rent|Phone/);
    });

    it("change field by field; every month is the same as no list", async () => {
      const { id } = await plans.addBill(rent, "bot");
      const changed = await plans.updateBill(
        id,
        {
          name: "House rent",
          amountPaise: 2_000_000,
          months: [...Array(12).keys()].map((m) => m + 1),
        },
        "bot",
      );
      expect(changed).toMatchObject({
        name: "House rent",
        day: 5,
        amountPaise: 2_000_000,
        months: null,
      });
      expect(await plans.updateBill(id, { amountPaise: null }, "bot")).toMatchObject({
        amountPaise: null,
      });
    });

    it("are removed and restored, never hard-deleted", async () => {
      const { id } = await plans.addBill(rent, "bot");
      await plans.removeBill(id, "bot");
      await plans.removeBill(id, "bot");
      expect(await plans.listBills()).toEqual([]);
      await expect(plans.updateBill(id, { day: 6 }, "bot")).rejects.toMatchObject({
        code: "deleted",
      });
      await plans.restoreBill(id, "bot");
      expect(await plans.listBills()).toHaveLength(1);
      expect((await audits("bill")).map((a) => a.action)).toEqual(["create", "delete", "restore"]);
      await expect(conn.db.execute(sql`delete from bills`)).rejects.toThrow();
    });

    it("refuse impossible values", async () => {
      const bad: [Partial<NewBill>, string][] = [
        [{ name: "   " }, "name"],
        [{ name: "x".repeat(41) }, "name"],
        [{ name: "Card 4111111111" }, "name"],
        [{ day: 0 }, "day"],
        [{ day: 32 }, "day"],
        [{ noticeDays: 21 }, "noticeDays"],
        [{ amountPaise: 0 }, "amountPaise"],
        [{ months: [] }, "months"],
        [{ months: [13] }, "months"],
      ];
      for (const [over, field] of bad) {
        await expect(plans.addBill({ ...rent, ...over }, "bot")).rejects.toMatchObject({ field });
      }
      await expect(
        plans.updateBill("00000000-0000-0000-0000-000000000000", { day: 1 }, "bot"),
      ).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("importing budgets.yaml and bills.yaml", () => {
    it("fills empty tables once, skipping unknown categories", async () => {
      expect(await plans.importFromFiles()).toEqual({ budgets: 1, bills: 1 });
      expect(await plans.listBudgets()).toMatchObject([{ amountPaise: 300_000 }]);
      expect(await plans.listBills()).toMatchObject([{ name: "Rent", amountPaise: 1_500_000 }]);
      expect(await plans.importFromFiles()).toEqual({ budgets: 0, bills: 0 });
      expect((await audits("bill"))[0]?.actor).toBe("system");
    });

    it("never brings back what the owner removed", async () => {
      await plans.importFromFiles();
      await plans.removeBudget(catId.eating_out as number, "bot");
      await plans.removeBill((await plans.listBills())[0]?.id as string, "bot");
      expect(await plans.importFromFiles()).toEqual({ budgets: 0, bills: 0 });
      expect(await plans.listBudgets()).toEqual([]);
      expect(await plans.listBills()).toEqual([]);
    });
  });

  describe("routes", () => {
    const app = () =>
      buildApp({
        logger: createLogger("test", { level: "silent" }),
        internalToken: TOKEN,
        users: fakeUsers(USER_A.id),
        statusRepo: { getStatus: async () => ({ schemaVersion: "7", dbTime: NOW }) },
        ledger: {
          ...fakeLedgerDeps(createLedgerRepo(conn.db, cipher, config, ME)),
          config,
          now: () => NOW,
        },
        exports: fakeExportDeps(),
        reconcile: fakeReconcileDeps(),
        notifications: fakeNotificationDeps(),
        ingest: fakeIngestDeps(),
        plans: { plans },
      });
    const call = (method: string, url: string, payload?: unknown) =>
      app().inject({
        method: method as "GET",
        url,
        payload: payload as object,
        headers: { authorization: `Bearer ${TOKEN}`, "x-cashlit-actor": "bot", ...USER_HEADER },
      });

    it("budgets: this month's spending next to each", async () => {
      const put = await call("PUT", `/v1/budgets/${catId.eating_out}`, { amountPaise: 500_000 });
      expect(put.json()).toMatchObject({ amount: "₹5,000" });
      const res = await call("GET", "/v1/budgets");
      expect(res.json()).toMatchObject({
        month: { firstDay: "2026-11-01", lastDay: "2026-11-30" },
        budgets: [
          {
            category: { id: catId.eating_out, slug: "eating_out" },
            spentPaise: 0,
            budget: "₹5,000",
            percent: 0,
            over: null,
          },
        ],
      });
      expect((await call("DELETE", `/v1/budgets/${catId.eating_out}`)).json()).toEqual({
        removed: true,
      });
      expect((await call("PUT", "/v1/budgets/abc", { amountPaise: 5 })).statusCode).toBe(400);
      expect((await call("PUT", `/v1/budgets/${catId.salary}`, { amountPaise: 5 })).json()).toEqual(
        { error: "invalid", field: "categoryId" },
      );
    });

    it("bills: added, changed, removed and restored, with the next due day", async () => {
      const body = { name: "Rent", day: 5, noticeDays: 2, amountPaise: 100, months: null };
      const added = await call("POST", "/v1/bills", body);
      expect(added.statusCode).toBe(201);
      const { id } = added.json();
      expect(added.json()).toMatchObject({ amount: "₹1", nextDue: "2026-12-05" });
      expect((await call("PATCH", `/v1/bills/${id}`, { day: 25 })).json()).toMatchObject({
        nextDue: "2026-11-25",
      });
      expect((await call("PATCH", `/v1/bills/${id}`, {})).statusCode).toBe(400);
      expect((await call("DELETE", `/v1/bills/${id}`)).statusCode).toBe(200);
      expect((await call("GET", "/v1/bills")).json()).toEqual({ bills: [] });
      expect((await call("POST", `/v1/bills/${id}/restore`)).statusCode).toBe(200);
      expect((await call("GET", "/v1/bills")).json().bills).toHaveLength(1);
      expect((await call("POST", "/v1/bills", { ...body, day: 40 })).json()).toEqual({
        error: "invalid",
        field: "day",
      });
      expect(
        (
          await call("PATCH", `/v1/bills/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`, {
            day: 1,
          })
        ).statusCode,
      ).toBe(404);
    });
  });
});
