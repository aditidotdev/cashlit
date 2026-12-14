import { z } from "zod";

/** Same names as the `txn_source` enum in the database. */
export const SOURCES = [
  "manual",
  "statement",
  "screenshot",
  "sms",
  "email",
  "notification",
] as const;
export type SourceName = (typeof SOURCES)[number];

const source = z.strictObject({ enabled: z.boolean() });
const clockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "must be HH:MM, 24-hour");

export const ingestionSchema = z.strictObject({
  sources: z.strictObject({
    manual: source,
    statement: source.extend({ stale_after_days: z.number().int().min(0).max(365) }),
    screenshot: source,
    sms: source,
    email: source,
    notification: source,
  } satisfies Record<SourceName, z.ZodType>),
  quiet_hours: z.strictObject({ from: clockTime, to: clockTime }),
});

export type IngestionConfig = z.infer<typeof ingestionSchema>;
