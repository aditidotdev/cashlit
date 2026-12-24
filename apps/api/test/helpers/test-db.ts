import { loadDotEnv } from "@cashlit/shared";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "../../src/db/client";
import { runMigrations } from "../../src/db/migrate";
import { users } from "../../src/db/schema";
import { PURGED_TABLES } from "../../src/ledger/purge";
import { asUser } from "../../src/users";

/**
 * Integration tests run against a separate database (TEST_DATABASE_URL), never
 * the real ledger. Create it once:
 *   docker compose exec postgres sh -c 'createdb -U "$POSTGRES_USER" cashlit_test'
 */
loadDotEnv();
export const testDbUrl = process.env.TEST_DATABASE_URL;

/** Throws unless the URL's database name ends in `_test`. */
export function assertTestDatabase(url: string): void {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!name.endsWith("_test")) {
    throw new Error(`refusing to run tests against database "${name}": name must end in _test`);
  }
}

/** Migrates the test database and returns a connection. Call in beforeAll. */
export async function openTestDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  if (!testDbUrl) throw new Error("TEST_DATABASE_URL is not set");
  assertTestDatabase(testDbUrl);
  await runMigrations(testDbUrl);
  return createDb(testDbUrl, { max: 2 });
}

/** Two people (D-047). Tests work as A; B is there to prove A never sees B's data. */
export const USER_A = { id: "00000000-0000-4000-8000-00000000000a", telegramId: 111, label: "a" };
export const USER_B = { id: "00000000-0000-4000-8000-00000000000b", telegramId: 222, label: "b" };
/** "Work as user A": what most tests pass where the API passes `requestUser`. */
export const ME = asUser(USER_A.id);
export const OTHER = asUser(USER_B.id);

/**
 * Empties every ledger table (TRUNCATE is allowed by the no-delete triggers),
 * then adds users A and B again.
 */
export async function resetLedger(db: Db): Promise<void> {
  const tables = [...PURGED_TABLES, "categories", "accounts", "users"].join(", ");
  await db.execute(sql.raw(`truncate table ${tables} restart identity cascade`));
  await db.insert(users).values([USER_A, USER_B]);
}
