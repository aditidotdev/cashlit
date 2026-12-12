import { loadDotEnv } from "@cashlit/shared";
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { createStatusRepo } from "../src/status";

// Runs against the local docker compose Postgres. Skipped if DATABASE_URL isn't set.
loadDotEnv();
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("status repo (Postgres)", () => {
  const conn = url ? createDb(url, { max: 1 }) : undefined;
  afterAll(async () => conn?.close());

  it("reads schema_version after migrations (migrations are idempotent)", async () => {
    if (!url || !conn) return;
    await runMigrations(url);
    await runMigrations(url);
    const info = await createStatusRepo(conn.db).getStatus();
    expect(info.schemaVersion).toBe("1");
    expect(Math.abs(info.dbTime.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
