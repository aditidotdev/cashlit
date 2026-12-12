import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/** Small key/value table for app-level facts (schema version, etc.). */
export const appMeta = pgTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
