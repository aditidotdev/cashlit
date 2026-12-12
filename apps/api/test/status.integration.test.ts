import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { createStatusRepo } from "../src/status";
import { openTestDb, testDbUrl } from "./helpers/test-db";

// Runs against the *_test database. Skipped if TEST_DATABASE_URL isn't set.
describe.skipIf(!testDbUrl)("status repo (Postgres)", () => {
  let conn: { db: Db; close: () => Promise<void> };
  beforeAll(async () => {
    conn = await openTestDb();
  });
  afterAll(async () => conn?.close());

  it("reads schema_version after migrations (migrations are idempotent)", async () => {
    await runMigrations(testDbUrl as string);
    const info = await createStatusRepo(conn.db).getStatus();
    expect(info.schemaVersion).toBe("2");
    expect(Math.abs(info.dbTime.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
