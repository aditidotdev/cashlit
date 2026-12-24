import { createLogger } from "@cashlit/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApiClient } from "../../bot/src/api-client";
import { reminderText } from "../../bot/src/messages";
import { buildApp } from "../src/app";
import { type AppConfig, loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { categories, notifications } from "../src/db/schema";
import { createLedgerRepo, type LedgerRepo, type NewTransaction } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createNotifier, type Notifier } from "../src/notifications";
import { createPlansRepo, type PlansRepo } from "../src/plans";
import { createReconciler, type Reconciler } from "../src/reconcile";
import { createReconcileQueries } from "../src/reconcile/queries";
import { bankAccount } from "./helpers/bank-file";
import { fakeExportDeps, fakeIngestDeps, fakeLedgerDeps, fakeUsers } from "./helpers/fake-ledger";
import { ME, openTestDb, resetLedger, testDbUrl, USER_A } from "./helpers/test-db";

/** The week of 9 to 15 November 2026; the 15th is a Sunday. */
const at = (local: string) => new Date(`2026-${local}:00+05:30`);
const SUNDAY_EVENING = at("11-15T20:00");

describe.skipIf(!testDbUrl)("reports, budgets and bills (Postgres)", () => {
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  const config: AppConfig = {
    ...loadAppConfig(),
    budgets: { monthly_paise: {} },
    bills: { bills: {} },
  };
  let conn: { db: Db; close: () => Promise<void> };
  let repo: LedgerRepo;
  let notifier: Notifier;
  let reconciler: Reconciler;
  let plans: PlansRepo;
  const catId: Record<string, number> = {};

  beforeAll(async () => {
    conn = await openTestDb();
    repo = createLedgerRepo(conn.db, cipher, config, ME);
    notifier = createNotifier(conn.db, cipher, config, ME);
    reconciler = createReconciler(conn.db, cipher, config, ME);
    plans = createPlansRepo(conn.db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
    for (const c of await conn.db.select().from(categories)) catId[c.slug] = c.id;
    await plans.setBudget(catId.eating_out as number, 100_000, "bot");
    await plans.setBudget(catId.bills as number, 50_000, "bot");
  });
  const rent = { name: "Rent", noticeDays: 2, amountPaise: null, months: null };

  const log = async (
    local: string,
    rupees: number,
    slug: string | null,
    over: Partial<NewTransaction> = {},
  ) =>
    (
      await repo.create(
        {
          amountPaise: rupees * 100,
          direction: "debit",
          occurredAt: at(local),
          paymentMethod: "cash",
          categoryId: slug === null ? null : (catId[slug] as number),
          ...over,
        },
        "bot",
      )
    ).transaction;
  const kinds = async (now: Date, from = notifier) => (await from.due(now)).map((n) => n.kind);
  const sendAll = async (now: Date) => {
    const due = await notifier.due(now);
    for (const n of due) await notifier.markSent(n.id);
    return due;
  };

  describe("the weekly report", () => {
    it("arrives once, with everything in it", async () => {
      await log("11-04T12:00", 100, "groceries"); // the week before
      await log("11-10T12:00", 250, "eating_out");
      await log("11-11T12:00", 50, "electricity");
      const guessed = await log("11-12T12:00", 30, null, { note: "chai" });
      await log("11-13T12:00", 20, null);

      expect(await notifier.due(at("11-15T19:59"))).toEqual([]);
      const [report, ...others] = await sendAll(SUNDAY_EVENING);
      expect(others).toEqual([]);
      expect(report).toMatchObject({
        kind: "weekly_report",
        summary: {
          bounds: { firstDay: "2026-11-09", lastDay: "2026-11-15" },
          debit: { totalPaise: 35_000, count: 4 },
        },
        previousSpentPaise: 10_000,
        // Filed just before the totals were added up.
        filing: { arrived: 2, filed: 1, guessed: 1, corrected: 0 },
        budgets: [
          { category: { slug: "eating_out" }, spentPaise: 28_000, percent: 28 },
          { category: { slug: "bills" }, spentPaise: 5_000, percent: 10 },
        ],
        coveredUpTo: null,
        toReview: 1,
      });
      expect((await repo.get(guessed.id))?.category?.slug).toBe("eating_out");
      expect(await notifier.due(at("11-15T21:00"))).toEqual([]);
      expect(await notifier.due(at("11-16T12:00"))).toEqual([]);
    });

    it("is kept until it was sent, also by a server that just restarted", async () => {
      await log("11-10T12:00", 250, "eating_out");
      const [first] = await notifier.due(SUNDAY_EVENING);
      const restarted = createNotifier(conn.db, cipher, config, ME);
      const [again] = await restarted.due(at("11-16T11:00"));
      expect(again?.id).toBe(first?.id);
      await restarted.markSent(again?.id as number);
      expect(await createNotifier(conn.db, cipher, config, ME).due(at("11-16T12:00"))).toEqual([]);
      expect(await conn.db.select().from(notifications)).toHaveLength(1);
    });

    it("says nothing about an empty week", async () => {
      expect(await notifier.due(SUNDAY_EVENING)).toEqual([]);
    });
  });

  it("the monthly report is about the month before", async () => {
    await log("11-10T12:00", 250, "eating_out");
    await log("12-01T09:00", 10, "eating_out");
    const due = await sendAll(at("12-01T10:00"));
    expect(due.map((n) => n.kind)).toEqual(["monthly_report"]);
    expect(due[0]).toMatchObject({
      summary: { bounds: { firstDay: "2026-11-01" }, debit: { totalPaise: 25_000 } },
      previousSpentPaise: null,
      budgets: [{ percent: 25 }, { percent: 0 }],
    });
    expect(await notifier.due(at("12-02T10:00"))).toEqual([]);
  });

  describe("budget alerts", () => {
    it("warn once, then once more when it is used up", async () => {
      await log("11-05T12:00", 600, "eating_out");
      expect(await notifier.due(at("11-06T12:00"))).toEqual([]);
      const parts = [
        { amountPaise: 15_000, categoryId: catId.eating_out as number, label: "food" },
        { amountPaise: 90_000, categoryId: catId.shopping as number, label: "bag" },
      ];
      await log("11-06T12:00", 1_050, null, { parts });
      expect(await sendAll(at("11-06T13:00"))).toMatchObject([
        { kind: "budget_alert", level: "warn", percent: 75, spentPaise: 75_000, day: "2026-11-06" },
      ]);
      await log("11-07T12:00", 50, "eating_out");
      expect(await notifier.due(at("11-07T13:00"))).toEqual([]);
      await log("11-07T14:00", 200, "eating_out");
      expect(await sendAll(at("11-07T15:00"))).toMatchObject([{ level: "over", percent: 100 }]);
      await log("11-08T12:00", 500, "eating_out");
      expect(await notifier.due(at("11-08T13:00"))).toEqual([]);
    });

    it("sub-categories count towards their parent", async () => {
      await log("11-05T12:00", 600, "electricity");
      expect(await notifier.due(at("11-06T12:00"))).toMatchObject([
        { category: { slug: "bills" }, level: "over" },
      ]);
    });

    it("start again next month", async () => {
      await log("11-05T12:00", 2_000, "eating_out");
      await sendAll(at("11-06T12:00"));
      await log("12-05T12:00", 2_000, "eating_out");
      expect(await kinds(at("12-15T12:00"))).toEqual(["budget_alert"]);
    });

    it("wait for the end of the quiet hours", async () => {
      await log("11-05T12:00", 2_000, "eating_out");
      expect(await notifier.due(at("11-06T03:00"))).toEqual([]);
      expect(await kinds(at("11-06T09:00"))).toEqual(["budget_alert"]);
    });

    it("don't exist without a budget", async () => {
      await log("11-05T12:00", 9_000, "eating_out");
      await plans.removeBudget(catId.eating_out as number, "bot");
      expect(await kinds(at("11-06T12:00"))).toEqual([]);
    });
  });

  it("a bill is reminded of once per due date", async () => {
    await plans.addBill({ ...rent, day: 5 }, "bot");
    expect(await notifier.due(at("11-02T12:00"))).toEqual([]);
    const [first] = await notifier.due(at("11-03T12:00"));
    expect(first).toMatchObject({ kind: "bill_due", name: "Rent", dueDay: "2026-11-05" });
    expect(first).not.toHaveProperty("id", expect.any(String));
    await notifier.markSent(first?.id as number);
    expect(await notifier.due(at("11-05T12:00"))).toEqual([]);
    expect(await notifier.due(at("12-04T12:00"))).toMatchObject([{ dueDay: "2026-12-05" }]);
  });

  it("a removed bill is not reminded of; a bill moved to another day is", async () => {
    const bill = await plans.addBill({ ...rent, day: 5 }, "bot");
    await plans.removeBill(bill.id, "bot");
    expect(await notifier.due(at("11-04T12:00"))).toEqual([]);
    await plans.restoreBill(bill.id, "bot");
    await sendAll(at("11-04T12:00"));
    await plans.updateBill(bill.id, { day: 6 }, "bot");
    expect(await notifier.due(at("11-05T12:00"))).toMatchObject([{ dueDay: "2026-11-06" }]);
  });

  it("the bot understands every message the API sends", async () => {
    await plans.addBill({ ...rent, day: 17, noticeDays: 5, amountPaise: 100 }, "bot");
    const all = config;
    await log("11-10T12:00", 2_000, "eating_out");
    await log("11-12T12:00", 30, null, { bankPayee: { name: "BLINKIT", upiId: null } });
    const app = buildApp({
      logger: createLogger("test", { level: "silent" }),
      internalToken: "t".repeat(64),
      users: fakeUsers(USER_A.id),
      statusRepo: { getStatus: async () => ({ schemaVersion: "6", dbTime: SUNDAY_EVENING }) },
      ledger: { ...fakeLedgerDeps(repo), config: all, now: () => SUNDAY_EVENING },
      exports: fakeExportDeps(),
      reconcile: { reconciler, queries: createReconcileQueries(conn.db, cipher, all, ME) },
      notifications: { notifier: createNotifier(conn.db, cipher, all, ME) },
      ingest: fakeIngestDeps(),
      plans: { plans },
    });
    const bot = createApiClient({
      telegramUser: () => 111,
      baseUrl: "http://api",
      token: "t".repeat(64),
      fetchFn: (async (url: string, init: RequestInit) => {
        const res = await app.inject({
          method: init.method as "GET",
          url: url.replace("http://api", ""),
          headers: init.headers as Record<string, string>,
          payload: init.body as string | undefined,
        });
        return new Response(res.body, { status: res.statusCode });
      }) as unknown as typeof fetch,
    });
    const due = await bot.getDueNotifications();
    expect(due.map((n) => n.kind)).toEqual(["bill_due", "budget_alert", "weekly_report"]);
    const text = due.map(reminderText).join("\n");
    expect(text).toContain("Rent (₹1) is due on 17 Nov, in 2 days.");
    expect(text).not.toMatch(/BLINKIT/);
    expect((await bot.nextReview()).card?.type).toBe("check_category");
    expect(await bot.getFiling()).toMatchObject({ arrived: 1, filed: 1 });

    // /budgets and /bills
    expect(await bot.setBudget(catId.shopping as number, 300_000)).toEqual({
      kind: "saved",
      value: null,
    });
    expect(await bot.setBudget(catId.electricity as number, 5)).toEqual({
      kind: "invalid",
      field: "categoryId",
    });
    expect((await bot.getBudgets()).budgets.map((b) => b.category.slug)).toEqual(
      ["eating_out", "shopping", "bills"].sort(
        (a, b) => (catId[a] as number) - (catId[b] as number),
      ),
    );
    expect(await bot.removeBudget(catId.shopping as number)).toBe(true);
    const added = await bot.addBill({
      name: "Phone",
      day: 1,
      noticeDays: 0,
      amountPaise: null,
      months: [3],
    });
    expect(added).toMatchObject({ kind: "saved", value: { name: "Phone", nextDue: "2027-03-01" } });
    const id = added.kind === "saved" ? added.value.id : "";
    expect(await bot.updateBill(id, { day: 40 })).toEqual({ kind: "invalid", field: "day" });
    expect(await bot.updateBill(id, { months: null })).toMatchObject({
      value: { months: null, nextDue: "2026-12-01" },
    });
    await bot.removeBill(id);
    expect((await bot.listBills()).map((b) => b.name)).toEqual(["Rent"]);
    await bot.restoreBill(id);
    expect(await bot.listBills()).toHaveLength(2);
  });

  it("filing: leaves out history, undone entries and entries that named their category", async () => {
    const queries = createReconcileQueries(conn.db, cipher, config, ME);
    const shop = (payee: string) => ({ payee, upiId: null });
    await log("11-05T12:00", 10, "eating_out");
    await reconciler.importStatement(
      bankAccount([
        ["2026-11-02", -70, shop("BLINKIT")], // history
        ["2026-11-06", -80, shop("BLINKIT")],
        ["2026-11-07", -90, shop("ZEPTO")],
        ["2026-11-08", -60, shop("SHARMA")],
        ["2026-11-09", -500, { payee: null, upiId: null, kind: "cash_withdrawal" }],
      ]).file("2026-11-01", "2026-11-10"),
      "script",
      { now: at("11-11T12:00") },
    );
    const undone = await log("11-09T12:00", 40, null, { note: "chai" });
    await reconciler.settle();
    await repo.softDelete(undone.id, "bot");
    const zepto = (await repo.exportRows()).find((t) => t.payeeName === "ZEPTO");
    await repo.update(zepto?.id as string, { categoryId: catId.shopping as number }, "bot");
    expect(await queries.filing(at("11-11T12:00"))).toEqual({
      arrived: 3,
      filed: 1,
      guessed: 2,
      corrected: 1,
    });
  });
});
