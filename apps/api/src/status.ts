import { eq, sql } from "drizzle-orm";
import type { Db } from "./db/client";
import { appMeta } from "./db/schema";

export interface StatusInfo {
  schemaVersion: string | null;
  dbTime: Date;
}

/** Reads status facts from Postgres. An interface so routes can be tested without a DB. */
export interface StatusRepo {
  getStatus(): Promise<StatusInfo>;
}

export function createStatusRepo(db: Db): StatusRepo {
  return {
    async getStatus() {
      const [row] = await db
        .select({ value: appMeta.value })
        .from(appMeta)
        .where(eq(appMeta.key, "schema_version"));
      const [now] = await db.execute<{ now: Date | string }>(sql`select now() as now`);
      return {
        schemaVersion: row?.value ?? null,
        dbTime: new Date(now?.now ?? Date.now()),
      };
    },
  };
}
