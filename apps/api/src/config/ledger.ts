import { z } from "zod";
import { firstDuplicate, slug } from "./schemas";

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const positiveInt = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const ledgerSchema = z
  .strictObject({
    display_timezone: z.string().refine(isValidTimeZone, "not a valid IANA time zone"),
    week_starts_on: z.enum(["monday", "sunday"]),
    limits: z.strictObject({
      min_amount_paise: positiveInt,
      max_amount_paise: positiveInt,
      max_quicklog_chars: positiveInt.max(4096),
      max_note_chars: positiveInt.max(4096),
      max_payee_chars: positiveInt.max(200),
      max_parts: z.number().int().min(2).max(99),
      max_list_page: positiveInt.max(1000),
      max_future_days: z.number().int().min(0).max(30),
    }),
    payment_methods: z.array(slug).min(1),
    accounts: z
      .array(
        z.strictObject({
          slug,
          label: z.string().trim().min(1).max(40),
          type: z.enum(["bank", "cash"]),
        }),
      )
      .min(1),
    default_account: slug,
    method_accounts: z.record(slug, slug).default({}),
  })
  .superRefine((cfg, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });

    if (cfg.limits.min_amount_paise > cfg.limits.max_amount_paise) {
      issue(["limits", "min_amount_paise"], "must not exceed max_amount_paise");
    }
    const dupMethod = firstDuplicate(cfg.payment_methods);
    if (dupMethod) issue(["payment_methods"], `duplicate method "${dupMethod}"`);

    const accountSlugs = cfg.accounts.map((a) => a.slug);
    const dupAccount = firstDuplicate(accountSlugs);
    if (dupAccount) issue(["accounts"], `duplicate account slug "${dupAccount}"`);
    if (!accountSlugs.includes(cfg.default_account)) {
      issue(["default_account"], `unknown account "${cfg.default_account}"`);
    }
    for (const [method, account] of Object.entries(cfg.method_accounts)) {
      if (!cfg.payment_methods.includes(method)) {
        issue(["method_accounts", method], `unknown payment method "${method}"`);
      }
      if (!accountSlugs.includes(account)) {
        issue(["method_accounts", method], `unknown account "${account}"`);
      }
    }
  });

export type LedgerConfig = z.infer<typeof ledgerSchema>;

/** The account a transaction with this payment method lands in. */
export function accountForMethod(cfg: LedgerConfig, method: string): string {
  return cfg.method_accounts[method] ?? cfg.default_account;
}
