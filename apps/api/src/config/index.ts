import { configPath, loadYamlConfig } from "@cashlit/shared";
import { type CategoriesConfig, categoriesSchema, flattenCategories } from "./categories";
import { type LedgerConfig, ledgerSchema } from "./ledger";
import { type QuicklogConfig, quicklogSchema } from "./quicklog";

export {
  type CategoriesConfig,
  type CategoryKind,
  type FlatCategory,
  flattenCategories,
  kindFits,
} from "./categories";
export { accountForMethod, type LedgerConfig } from "./ledger";
export type { QuicklogConfig } from "./quicklog";

export interface AppConfig {
  ledger: LedgerConfig;
  categories: CategoriesConfig;
  quicklog: QuicklogConfig;
}

/**
 * Checks that the three files agree with each other. Each file is already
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

  if (problems.length > 0) {
    throw new Error(`Config files disagree:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return cfg;
}

/** Loads and validates config/ledger.yaml, categories.yaml and quicklog.yaml. */
export function loadAppConfig(resolve: (file: string) => string = configPath): AppConfig {
  return crossValidate({
    ledger: loadYamlConfig(resolve("ledger.yaml"), ledgerSchema),
    categories: loadYamlConfig(resolve("categories.yaml"), categoriesSchema),
    quicklog: loadYamlConfig(resolve("quicklog.yaml"), quicklogSchema),
  });
}
