import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { notifications } from "../src/db/schema";
import { syncReferenceData } from "../src/ledger/sync";
import { createNotifier, type Notifier } from "../src/notifications";
import { createReconciler, type Reconciler } from "../src/reconcile";
import { bankAccount } from "./helpers/bank-file";
import { ME, openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

describe.skipIf(!testDbUrl)("reminders (Postgres)", () => {
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  // Without the owner's own budgets and bills, if this machine has them.
  const base = loadAppConfig();
  const off = { enabled: false, time: "20:00", late_days: 0 };
  const config = {
    ...base,
    budgets: { monthly_paise: {} },
    bills: { bills: {} },
    // Reports have their own tests.
    reminders: { ...base.reminders, weekly_report: off, monthly_report: off },
  };
  const account = bankAccount([["2026-11-03", -100]]);
  /** 2 pm in India. */
  const on = (day: string) => new Date(`${day}T14:00:00+05:30`);
  let conn: { db: Db; close: () => Promise<void> };
  let notifier: Notifier;
  let reconciler: Reconciler;

  beforeAll(async () => {
    conn = await openTestDb();
    notifier = createNotifier(conn.db, cipher, config, ME);
    reconciler = createReconciler(conn.db, cipher, config, ME);
  });
  afterAll(async () => conn?.close());
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
  });
  const load = (from: string, to: string) =>
    reconciler.importStatement(account.file(from, to), "script", { now: on("2026-12-14") });

  it("has nothing to say before the first statement", async () => {
    expect(await notifier.due(on("2026-12-14"))).toEqual([]);
  });

  it("is due once per covered day, and again after the next statement goes stale", async () => {
    await load("2026-11-01", "2026-11-10");
    expect(await notifier.due(on("2026-11-24"))).toEqual([]);

    // Unsent: offered again, as the same reminder.
    const [first] = await notifier.due(on("2026-11-25"));
    expect(first).toMatchObject({
      kind: "statement_stale",
      coveredUpTo: "2026-11-10",
      daysAgo: 15,
    });
    const [again] = await notifier.due(on("2026-11-26"));
    expect(again).toMatchObject({ id: first?.id, daysAgo: 16 });

    await notifier.markSent(first?.id as number);
    await notifier.markSent(first?.id as number);
    expect(await notifier.due(on("2026-12-10"))).toEqual([]);

    await load("2026-11-10", "2026-11-20");
    expect(await notifier.due(on("2026-11-30"))).toEqual([]);
    const [second] = await notifier.due(on("2026-12-05"));
    expect(second).toMatchObject({ coveredUpTo: "2026-11-20", daysAgo: 15 });
    expect(await conn.db.select().from(notifications)).toHaveLength(2);
  });

  it("waits for the end of the quiet hours", async () => {
    await load("2026-11-01", "2026-11-10");
    expect(await notifier.due(new Date("2026-11-28T00:00:00+05:30"))).toEqual([]);
    expect(await notifier.due(new Date("2026-11-28T08:59:00+05:30"))).toEqual([]);
    expect(await notifier.due(new Date("2026-11-28T09:00:00+05:30"))).toHaveLength(1);
    expect(await notifier.due(new Date("2026-11-28T23:59:00+05:30"))).toHaveLength(1);
  });

  it("drops an unsent reminder once a newer statement is in", async () => {
    await load("2026-11-01", "2026-11-10");
    expect(await notifier.due(on("2026-11-25"))).toHaveLength(1);
    await load("2026-11-10", "2026-11-24");
    expect(await notifier.due(on("2026-11-25"))).toEqual([]);
  });

  it("refuses to confirm a reminder that doesn't exist", async () => {
    await expect(notifier.markSent(999)).rejects.toMatchObject({ code: "not_found" });
  });
});
