import { existsSync } from "node:fs";
import { configPath, loadYamlConfig } from "@cashlit/shared";
import { type CategoriesConfig, categoriesSchema, flattenCategories } from "./categories";
import { type CategoriseConfig, categoriseSchema } from "./categorise";
import { type IngestionConfig, ingestionSchema } from "./ingestion";
import { type LedgerConfig, ledgerSchema } from "./ledger";
import { type QuicklogConfig, quicklogSchema } from "./quicklog";
import { type ReconcileConfig, reconcileSchema } from "./reconcile";
import {
  type BillsConfig,
  type BudgetsConfig,
  billsSchema,
  budgetsSchema,
  type RemindersConfig,
  remindersSchema,
} from "./reminders";

export {
  type CategoriesConfig,
  type CategoryKind,
  type FlatCategory,
  flattenCategories,
  kindFits,
} from "./categories";
export type { CategoriseConfig } from "./categorise";
export type { IngestionConfig } from "./ingestion";
export { accountForMethod, type LedgerConfig } from "./ledger";
export type { QuicklogConfig } from "./quicklog";
export type { ReconcileConfig } from "./reconcile";
export type { BillsConfig, BudgetsConfig, RemindersConfig } from "./reminders";

export interface AppConfig {
  ledger: LedgerConfig;
  categories: CategoriesConfig;
  quicklog: QuicklogConfig;
  reconcile: ReconcileConfig;
  ingestion: IngestionConfig;
  categorise: CategoriseConfig;
  reminders: RemindersConfig;
  budgets: BudgetsConfig;
  bills: BillsConfig;
}

/**
 * Checks that the files agree with each other. Each file is already
 * valid on its own; this catches e.g. a keyword pointing at a removed category.
 */
export function crossValidate(cfg: AppConfig): AppConfig {
  const problems: string[] = [];
  const categorySlugs = new Set(flattenCategories(cfg.categories).map((c) => c.slug));
  const methods = new Set(cfg.ledger.payment_methods);

  for (const s of Object.keys(cfg.quicklog.category_keywords)) {
    if (!categorySlugs.has(s))
      problems.push(`quicklog.yaml category_keywords: unknown category "${s}"`);
  }
  for (const m of Object.keys(cfg.quicklog.payment_methods)) {
    if (!methods.has(m))
      problems.push(`quicklog.yaml payment_methods: "${m}" is not in ledger.yaml`);
  }
  if (!methods.has(cfg.quicklog.default_payment_method)) {
    problems.push(
      `quicklog.yaml default_payment_method: "${cfg.quicklog.default_payment_method}" is not in ledger.yaml`,
    );
  }
  if (cfg.ledger.limits.max_note_chars > cfg.ledger.limits.max_quicklog_chars) {
    // A quick-log note is part of the quick-log text, so a longer note limit would be unreachable.
    problems.push("ledger.yaml limits: max_note_chars must not exceed max_quicklog_chars");
  }

  if (cfg.ledger.accounts.find((a) => a.slug === cfg.reconcile.account)?.type !== "bank") {
    problems.push(`reconcile.yaml account: "${cfg.reconcile.account}" is not a bank account`);
  }
  for (const s of Object.values(cfg.reconcile.kind_categories)) {
    if (!categorySlugs.has(s))
      problems.push(`reconcile.yaml kind_categories: unknown category "${s}"`);
  }

  const topSpending = new Set(
    cfg.categories.categories.flatMap((c) => (c.kind === "expense" ? [c.slug] : [])),
  );
  for (const s of Object.keys(cfg.budgets.monthly_paise)) {
    if (!topSpending.has(s))
      problems.push(`budgets.yaml: "${s}" is not a top-level spending category`);
  }

  if (problems.length > 0) {
    throw new Error(`Config files disagree:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return cfg;
}

/** Loads and validates every file in config/ that the API uses. */
export function loadAppConfig(resolve: (file: string) => string = configPath): AppConfig {
  // The owner's own amounts: not in git, and fine to leave out.
  const budgets = resolve("budgets.yaml");
  const bills = resolve("bills.yaml");
  return crossValidate({
    ledger: loadYamlConfig(resolve("ledger.yaml"), ledgerSchema),
    categories: loadYamlConfig(resolve("categories.yaml"), categoriesSchema),
    quicklog: loadYamlConfig(resolve("quicklog.yaml"), quicklogSchema),
    reconcile: loadYamlConfig(resolve("reconcile.yaml"), reconcileSchema),
    ingestion: loadYamlConfig(resolve("ingestion.yaml"), ingestionSchema),
    categorise: loadYamlConfig(resolve("categorise.yaml"), categoriseSchema),
    reminders: loadYamlConfig(resolve("reminders.yaml"), remindersSchema),
    budgets: existsSync(budgets) ? loadYamlConfig(budgets, budgetsSchema) : { monthly_paise: {} },
    bills: existsSync(bills) ? loadYamlConfig(bills, billsSchema) : { bills: {} },
  });
}
