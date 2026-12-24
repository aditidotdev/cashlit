import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { createQuickLogParser } from "../src/ledger/quicklog";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import type { ExportEmail, Mailer } from "../src/mailer";
import { createNotifier } from "../src/notifications";
import { createReconciler } from "../src/reconcile";
import { createReconcileQueries } from "../src/reconcile/queries";
import { createSettingsRepo } from "../src/settings";
import { createStatusRepo } from "../src/status";
import { createUsersRepo, requestUser } from "../src/users";
import { bankAccount } from "./helpers/bank-file";
import { fakeIngestDeps, fakePlansDeps } from "./helpers/fake-ledger";
import { openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

// The whole path with no fakes: HTTP → validation → parser → repo → Postgres (test DB).
describe.skipIf(!testDbUrl)("API end to end (Postgres)", () => {
  const TOKEN = "t".repeat(64);
  const headers = {
    authorization: `Bearer ${TOKEN}`,
    "x-cashlit-actor": "bot",
    "x-cashlit-user": "111",
  };
  const NOW = new Date("2026-12-13T08:30:00Z"); // Sun 13 Dec 2026, 14:00 IST
  const config = loadAppConfig();
  let conn: { db: Db; close: () => Promise<void> };
  let app: ReturnType<typeof buildApp>;
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  const sent: ExportEmail[] = [];
  const mailer: Mailer = {
    sendExport: async (mail) => {
      sent.push(mail);
    },
  };

  beforeAll(async () => {
    conn = await openTestDb();
    app = buildApp({
      logger: createLogger("test", {
        level: "silent",
        destination: new Writable({ write: (_c, _e, cb) => cb() }),
      }),
      internalToken: TOKEN,
      users: createUsersRepo(conn.db),
      statusRepo: createStatusRepo(conn.db),
      ledger: {
        repo: createLedgerRepo(conn.db, cipher, config, requestUser),
        config,
        parseQuickLog: createQuickLogParser(config),
        now: () => NOW,
      },
      exports: { settings: createSettingsRepo(conn.db, cipher, requestUser), mailer },
      reconcile: {
        reconciler: createReconciler(conn.db, cipher, config, requestUser),
        queries: createReconcileQueries(conn.db, cipher, config, requestUser),
      },
      notifications: { notifier: createNotifier(conn.db, cipher, config, requestUser) },
      ingest: fakeIngestDeps(),
      plans: fakePlansDeps(),
    });
  });
  afterAll(async () => {
    await app?.close();
    await conn?.close();
  });
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
  });

  const quickLog = (text: string, clientRef?: string) =>
    app.inject({ method: "POST", url: "/v1/quick-log", headers, payload: { text, clientRef } });
  const summary = async (period: string) =>
    (await app.inject({ method: "GET", url: `/v1/summary?period=${period}`, headers })).json();

  it("logs one payment over two categories, then splits it differently", async () => {
    const saved = (await quickLog("500 blinkit 300 food rest makeup", "tg:1:9")).json();
    expect(saved).toMatchObject({
      needsCategory: false,
      transaction: {
        amount: "₹500",
        category: null,
        parts: [
          { amount: "₹300", category: { slug: "eating_out" }, label: "food" },
          { amount: "₹200", category: { slug: "personal_care" }, label: "makeup" },
        ],
      },
    });
    const resplit = await app.inject({
      method: "PATCH",
      url: `/v1/transactions/${saved.transaction.id}`,
      headers,
      payload: { splitText: "450 food 50 makeup" },
    });
    expect(resplit.statusCode).toBe(200);
    const { debit } = await summary("today");
    expect(debit).toMatchObject({ total: "₹500", count: 1 });
    expect(debit.byCategory.map((l: { total: string }) => l.total)).toEqual(["₹450", "₹50"]);
  });

  it("logs, edits, undoes and totals a day of entries", async () => {
    const chai = await quickLog("250 chai", "tg:1:1");
    expect(chai.statusCode).toBe(201);
    expect(chai.json().transaction).toMatchObject({
      amount: "₹250",
      category: { slug: "eating_out" },
    });

    // Telegram redelivers the same message: no second entry.
    expect((await quickLog("250 chai", "tg:1:1")).statusCode).toBe(200);

    await quickLog("120 auto cash", "tg:1:2");
    const papa = (await quickLog("got 5000 from papa", "tg:1:3")).json();
    expect(papa).toMatchObject({
      needsCategory: true,
      transaction: { direction: "credit", payeeName: "papa" },
    });

    // Pick a category for the credit, using the id from the picker endpoint.
    const income = (
      await app.inject({ method: "GET", url: "/v1/categories?kind=income", headers })
    ).json().categories as { id: number; slug: string }[];
    const gift = income.find((c) => c.slug === "gift_received");
    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/transactions/${papa.transaction.id}`,
      headers,
      payload: { categoryId: gift?.id },
    });
    expect(patched.json().transaction).toMatchObject({
      status: "confirmed",
      category: { slug: "gift_received" },
    });

    // An expense category on money coming in is refused.
    const food = (await app.inject({ method: "GET", url: "/v1/categories?kind=expense", headers }))
      .json()
      .categories.find((c: { slug: string }) => c.slug === "eating_out");
    const wrongKind = await app.inject({
      method: "PATCH",
      url: `/v1/transactions/${papa.transaction.id}`,
      headers,
      payload: { categoryId: food.id },
    });
    expect([wrongKind.statusCode, wrongKind.json()]).toEqual([
      400,
      { error: "invalid", field: "categoryKind" },
    ]);

    // Undo the auto ride.
    const auto = (await app.inject({ method: "GET", url: "/v1/transactions", headers }))
      .json()
      .items.find((t: { note: string }) => t.note === "auto");
    await app.inject({ method: "DELETE", url: `/v1/transactions/${auto.id}`, headers });

    const today = await summary("today");
    expect(today.debit).toMatchObject({ total: "₹250", count: 1 });
    expect(today.debit.byCategory).toEqual([
      {
        category: expect.objectContaining({ slug: "eating_out" }),
        totalPaise: 25_000,
        total: "₹250",
        count: 1,
      },
    ]);
    expect(today.credit).toMatchObject({ total: "₹5,000", count: 1 });

    // Restore it: the week now includes it.
    await app.inject({ method: "POST", url: `/v1/transactions/${auto.id}/restore`, headers });
    expect((await summary("week")).debit).toMatchObject({ totalPaise: 37_000, count: 2 });
  });

  it("a yesterday entry is in the week but not today", async () => {
    await quickLog("90 lunch yesterday");
    expect((await summary("today")).count).toBe(0);
    expect((await summary("week")).debit.total).toBe("₹90");
  });

  it("exports active rows by email with the address stored encrypted", async () => {
    sent.length = 0;
    const noEmail = await app.inject({ method: "POST", url: "/v1/export", headers });
    expect([noEmail.statusCode, noEmail.json()]).toEqual([409, { error: "no_export_email" }]);

    const put = await app.inject({
      method: "PUT",
      url: "/v1/settings/export-email",
      headers,
      payload: { email: "rohit.k@gmail.com" },
    });
    expect(put.json()).toEqual({ email: "r***@gmail.com" });
    const stored = await conn.db.execute<{ value_enc: string }>(
      sql`select value_enc from user_settings where key = 'export_email'`,
    );
    expect(stored[0]?.value_enc).toMatch(/^v1\./);
    expect(JSON.stringify(stored)).not.toContain("rohit");

    await quickLog("250 masala chai to Ramesh", "tg:2:1");
    const gone = (await quickLog("30 undone snack", "tg:2:2")).json().transaction.id;
    await quickLog("40 =HYPERLINK chai", "tg:2:3");
    await app.inject({ method: "DELETE", url: `/v1/transactions/${gone}`, headers });

    const count = await app.inject({ method: "GET", url: "/v1/transactions/count", headers });
    expect(count.json()).toEqual({ count: 2 });

    const res = await app.inject({ method: "POST", url: "/v1/export", headers });
    expect(res.json()).toEqual({ rows: 2, to: "r***@gmail.com" });
    expect(sent).toHaveLength(1);
    const mail = sent[0] as ExportEmail;
    expect(mail.to).toBe("rohit.k@gmail.com");
    expect(mail.filename).toBe("cashlit-export-2026-12-13.csv");
    const lines = mail.csv.split("\r\n");
    expect(lines).toHaveLength(4); // header, 2 rows, trailing empty
    // Same timestamp, so the order between the two rows falls back to their random ids.
    expect(lines).toContainEqual(
      expect.stringContaining(
        "2026-12-13 14:00,250.00,debit,Eating out / Ordered,,upi,SBI savings,Ramesh,masala chai",
      ),
    );
    expect(lines).toContainEqual(expect.stringContaining(",'=HYPERLINK chai,"));
  });

  it("delete-all hides everything and undo brings back only that batch", async () => {
    await quickLog("250 chai", "tg:3:1");
    const early = (await quickLog("90 lunch", "tg:3:2")).json().transaction.id;
    await app.inject({ method: "DELETE", url: `/v1/transactions/${early}`, headers });

    const refused = await app.inject({
      method: "POST",
      url: "/v1/delete-all",
      headers,
      payload: { confirm: "yes" },
    });
    expect(refused.statusCode).toBe(400);

    const del = await app.inject({
      method: "POST",
      url: "/v1/delete-all",
      headers,
      payload: { confirm: "DELETE ALL" },
    });
    expect(del.json()).toMatchObject({ count: 1 });
    expect((await summary("today")).count).toBe(0);

    const undo = await app.inject({
      method: "POST",
      url: "/v1/restore-all",
      headers,
      payload: { batchId: del.json().batchId },
    });
    expect(undo.json()).toEqual({ count: 1 });
    expect((await summary("today")).debit.total).toBe("₹250"); // lunch stays undone

    // Rows are never removed.
    const total = await conn.db.execute<{ n: string }>(sql`select count(*) as n from transactions`);
    expect(total[0]?.n).toBe("2");
  });

  it("correcting a date in the chat links the entry to its bank line at once", async () => {
    const entry = (await quickLog("80 lunch", "tg:1:1")).json().transaction; // dated 13 Dec
    const file = bankAccount([["2026-12-07", -80, { payee: "ROHIT K" }]]).file(
      "2026-12-01",
      "2026-12-12",
    );
    const imported = await app.inject({
      method: "POST",
      url: "/v1/statements/import",
      headers,
      payload: { dryRun: false, statement: file },
    });
    expect(imported.json().counts).toMatchObject({ added: 1, matched: 0 });
    expect((await summary("month")).debit).toMatchObject({ totalPaise: 16_000, count: 2 });

    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/transactions/${entry.id}`,
      headers,
      payload: { dateText: "7/12" },
    });
    expect(patched.json().transaction).toMatchObject({ id: entry.id, payeeFromBank: true });
    expect((await summary("month")).debit).toMatchObject({ totalPaise: 8_000, count: 1 });
  });
});
