import { Writable } from "node:stream";
import { createLogger } from "@cashlit/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { createQuickLogParser } from "../src/ledger/quicklog";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createStatusRepo } from "../src/status";
import { openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

// The whole path with no fakes: HTTP → validation → parser → repo → Postgres (test DB).
describe.skipIf(!testDbUrl)("API end to end (Postgres)", () => {
  const TOKEN = "t".repeat(64);
  const headers = { authorization: `Bearer ${TOKEN}`, "x-cashlit-actor": "bot" };
  const NOW = new Date("2026-12-13T08:30:00Z"); // Sun 13 Dec 2026, 14:00 IST
  const config = loadAppConfig();
  let conn: { db: Db; close: () => Promise<void> };
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    conn = await openTestDb();
    app = buildApp({
      logger: createLogger("test", {
        level: "silent",
        destination: new Writable({ write: (_c, _e, cb) => cb() }),
      }),
      internalToken: TOKEN,
      statusRepo: createStatusRepo(conn.db),
      ledger: {
        repo: createLedgerRepo(
          conn.db,
          createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) }),
          config,
        ),
        config,
        parseQuickLog: createQuickLogParser(config),
        now: () => NOW,
      },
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

  it("logs, edits, undoes and totals a day of entries", async () => {
    const chai = await quickLog("250 chai", "tg:1:1");
    expect(chai.statusCode).toBe(201);
    expect(chai.json().transaction).toMatchObject({
      amount: "₹250",
      category: { slug: "chai_snacks" },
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
      .categories.find((c: { slug: string }) => c.slug === "food");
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
        category: expect.objectContaining({ slug: "food" }),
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
});
