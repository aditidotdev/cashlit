import { z } from "zod";
import { slug } from "./schemas";

/** Line kinds the Python parser can send (services/parser/.../statement/config.py KINDS). */
export const LINE_KINDS = ["cash_withdrawal", "bank_charge"] as const;
export type LineKind = (typeof LINE_KINDS)[number];

export const reconcileSchema = z
  .strictObject({
    account: slug,
    auto_match_days: z.number().int().min(0).max(7),
    window_days: z.number().int().min(0).max(14),
    max_amount_paise: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    max_lines: z.number().int().positive().max(50_000),
    kind_categories: z.record(z.enum(LINE_KINDS), slug),
  })
  .refine((c) => c.auto_match_days <= c.window_days, {
    path: ["auto_match_days"],
    message: "must not exceed window_days",
  });

export type ReconcileConfig = z.infer<typeof reconcileSchema>;
