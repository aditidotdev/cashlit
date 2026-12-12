import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import type { Db } from "../src/db/client";
import { databaseName, ledgerCounts, purgeLedger } from "../src/ledger/purge";
import { createLedgerRepo } from "../src/ledger/repo";
import { syncReferenceData } from "../src/ledger/sync";
import { createSettingsRepo } from "../src/settings";
import { openTestDb, resetLedger, testDbUrl } from "./helpers/test-db";

describe("databaseName", () => {
  it("reads the name from the URL", () => {
    expect(databaseName("postgres://u:p@127.0.0.1:5432/cashlit")).toBe("cashlit");
    expect(databaseName("postgres://u:p@h/cashlit_test?sslmode=disable")).toBe("cashlit_test");
  });
});

describe.skipIf(!testDbUrl)("purge (Postgres)", () => {
  const config = loadAppConfig();
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  let conn: { db: Db; close: () => Promise<void> };

  beforeAll(async () => {
    conn = await openTestDb();
  });
  afterAll(async () => {
    await conn?.close();
  });
  beforeEach(async () => {
    await resetLedger(conn.db);
    await syncReferenceData(conn.db, config);
  });

  it("counts, then empties ledger, payees, audit and settings but keeps categories", async () => {
    const repo = createLedgerRepo(conn.db, cipher, config);
    await repo.create(
      {
        amountPaise: 25_000,
        direction: "debit",
        occurredAt: new Date(),
        paymentMethod: "upi",
        payeeName: "Ramesh",
        note: "chai",
      },
      "api",
    );
    await createSettingsRepo(conn.db, cipher).setExportEmail("a@b.in", "bot");

    expect(await ledgerCounts(conn.db)).toEqual({
      transactions: 1,
      payees: 1,
      audit_log: 2,
      user_settings: 1,
    });
    await purgeLedger(conn.db);
    expect(await ledgerCounts(conn.db)).toEqual({
      transactions: 0,
      payees: 0,
      audit_log: 0,
      user_settings: 0,
    });
    expect((await repo.listCategories()).length).toBeGreaterThan(0);
  });
});
