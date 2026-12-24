import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "../src/db/client";
import { migrationsFolder } from "../src/db/migrate";
import { MIGRATED_OWNER_ID } from "../src/db/schema";
import { assertTestDatabase, testDbUrl } from "./helpers/test-db";

/**
 * 0014 (D-047) on a database that already has data, like the owner's: every row
 * ends up the owner's, nothing is lost, and new rows must name their user.
 * Runs in a database of its own, made and dropped here.
 */
describe.skipIf(!testDbUrl)("migration 0014: users (Postgres)", () => {
  const name = "cashlit_users_migration_test";
  const url = new URL(testDbUrl as string);
  url.pathname = `/${name}`;
  assertTestDatabase(url.toString());
  const admin = createDb(testDbUrl as string, { max: 1 });
  const before = mkdtempSync(join(tmpdir(), "cashlit-migrations-"));

  afterAll(async () => {
    await admin.db.execute(sql.raw(`drop database if exists ${name}`));
    await admin.close();
    rmSync(before, { recursive: true, force: true });
  });

  it("gives every existing row to the owner, and keeps it all", async () => {
    // The migrations up to 0013 only.
    cpSync(migrationsFolder, before, { recursive: true });
    const journalFile = join(before, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 13);
    writeFileSync(journalFile, JSON.stringify(journal));
    rmSync(join(before, "0014_users.sql"));

    await admin.db.execute(sql.raw(`drop database if exists ${name}`));
    await admin.db.execute(sql.raw(`create database ${name}`));
    const { db, close } = createDb(url.toString(), { max: 1 });
    try {
      await migrate(db, { migrationsFolder: before });
      await db.execute(sql`
        insert into categories (slug, name, emoji, kind) values ('food', 'Food', 'x', 'expense')`);
      await db.execute(sql`insert into accounts (slug, label, type) values ('sbi', 'SBI', 'bank')`);
      await db.execute(sql`
        insert into payees (id, display_name_enc, name_hash)
        values ('11111111-1111-4111-8111-111111111111', 'v1.x', 'h1')`);
      await db.execute(sql`
        insert into transactions (id, amount_paise, direction, occurred_at, account_id, payee_id,
          category_id, payment_method, source, status, client_ref)
        values ('22222222-2222-4222-8222-222222222222', 2500, 'debit', now(), 1,
          '11111111-1111-4111-8111-111111111111', 1, 'upi', 'manual', 'confirmed', 'tg:1:1')`);
      await db.execute(sql`
        insert into audit_log (entity_type, entity_id, action, actor)
        values ('transaction', 'x', 'create', 'bot')`);
      await db.execute(sql`insert into budgets (category_id, amount_paise) values (1, 100)`);
      await db.execute(
        sql`insert into user_settings (key, value_enc) values ('export_email', 'v1.x')`,
      );
      await db.execute(sql`insert into notifications (kind, dedupe_key) values ('k', 'd')`);

      await migrate(db, { migrationsFolder });

      const [users] = await db.execute<{ id: string; label: string; telegram_id: string | null }>(
        sql`select id, label, telegram_id from users`,
      );
      expect(users).toEqual({ id: MIGRATED_OWNER_ID, label: "owner", telegram_id: null });
      for (const table of [
        "transactions",
        "payees",
        "audit_log",
        "budgets",
        "user_settings",
        "notifications",
      ]) {
        const [row] = await db.execute<{ all: string; owners: string }>(
          sql.raw(`select count(*) as all,
            count(*) filter (where user_id = '${MIGRATED_OWNER_ID}') as owners from ${table}`),
        );
        expect([table, row?.all, row?.owners]).toEqual([table, "1", "1"]);
      }
      // The default only filled old rows: a new one must say whose it is.
      const err = await db
        .execute(sql`insert into notifications (kind, dedupe_key) values ('k', 'e')`)
        .then(
          () => null,
          (e: { cause?: { code?: string }; code?: string }) => e.cause?.code ?? e.code,
        );
      expect(err).toBe("23502"); // not_null_violation
      const [version] = await db.execute<{ value: string }>(
        sql`select value from app_meta where key = 'schema_version'`,
      );
      expect(version?.value).toBe("8");
    } finally {
      await close();
    }
  });

  it("makes no owner when there is no data yet", async () => {
    await admin.db.execute(sql.raw(`drop database if exists ${name}`));
    await admin.db.execute(sql.raw(`create database ${name}`));
    const { db, close } = createDb(url.toString(), { max: 1 });
    try {
      await migrate(db, { migrationsFolder });
      const [row] = await db.execute<{ n: string }>(sql`select count(*) as n from users`);
      expect(row?.n).toBe("0");
    } finally {
      await close();
    }
  });
});
