import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger, loadDotEnv, parseEnv } from "@cashlit/shared";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { z } from "zod";
import { createDb } from "./client";

export const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

export async function runMigrations(databaseUrl: string): Promise<void> {
  const { db, close } = createDb(databaseUrl, { max: 1 });
  try {
    await migrate(db, { migrationsFolder });
  } finally {
    await close();
  }
}

// Run directly: `npm run db:migrate`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadDotEnv();
  const env = parseEnv(z.object({ DATABASE_URL: z.string().min(1) }));
  const log = createLogger("migrate");
  runMigrations(env.DATABASE_URL)
    .then(() => log.info({ event: "migrations_applied" }, "migrations applied"))
    .catch((err: unknown) => {
      log.error({ event: "migrations_failed", err }, "migrations failed");
      process.exitCode = 1;
    });
}
