import { z } from "zod";
import { clockTime, firstDuplicate, slug } from "./schemas";

const lateDays = z.number().int().min(0).max(31);
const report = z.strictObject({ enabled: z.boolean(), time: clockTime, late_days: lateDays });

export const remindersSchema = z.strictObject({
  weekly_report: report,
  monthly_report: report,
  budget_alerts: z.strictObject({
    warn_percent: z.number().int().min(1).max(99),
    ahead_points: z.number().int().min(0).max(99),
  }),
  bills: z.strictObject({ late_days: z.number().int().min(0).max(5) }),
});
export type RemindersConfig = z.infer<typeof remindersSchema>;

const paise = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/**
 * config/budgets.yaml: optional and not in git. Read only to fill an empty budgets
 * table once (D-046); after that budgets are set in the chat.
 */
export const budgetsSchema = z.strictObject({ monthly_paise: z.record(slug, paise) });
export type BudgetsConfig = z.infer<typeof budgetsSchema>;

/** config/bills.yaml: like budgets.yaml, only fills an empty bills table once. */
export const billsSchema = z.strictObject({
  bills: z.record(
    slug,
    z.strictObject({
      name: z.string().trim().min(1).max(40),
      day: z.number().int().min(1).max(31),
      /** Short enough that two months' reminders never overlap. */
      notice_days: z.number().int().min(0).max(20),
      amount_paise: paise.optional(),
      /** Only these months, 1-12. Without it: every month. */
      months: z
        .array(z.number().int().min(1).max(12))
        .min(1)
        .refine((m) => firstDuplicate(m) === undefined, "a month appears twice")
        .optional(),
    }),
  ),
});
export type BillsConfig = z.infer<typeof billsSchema>;
