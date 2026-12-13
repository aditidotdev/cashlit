import { z } from "zod";

/** Same names as the `txn_source` enum in the database. */
export const SOURCES = ["manual", "statement", "sms", "email", "notification"] as const;
export type SourceName = (typeof SOURCES)[number];

export const ingestionSchema = z.strictObject({
  sources: z.record(z.enum(SOURCES), z.strictObject({ enabled: z.boolean() })),
});

export type IngestionConfig = z.infer<typeof ingestionSchema>;
