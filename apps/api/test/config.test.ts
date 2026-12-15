import { readFileSync } from "node:fs";
import { configPath, parseConfig } from "@cashlit/shared";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  type AppConfig,
  accountForMethod,
  crossValidate,
  flattenCategories,
  loadAppConfig,
} from "../src/config";
import { categoriesSchema } from "../src/config/categories";
import { categoriseSchema } from "../src/config/categorise";
import { ingestionSchema } from "../src/config/ingestion";
import { ledgerSchema } from "../src/config/ledger";
import { quicklogSchema } from "../src/config/quicklog";
import { reconcileSchema } from "../src/config/reconcile";
import { billsSchema, budgetsSchema, remindersSchema } from "../src/config/reminders";

/** A fresh, mutable copy of a real config file's raw YAML. */
// biome-ignore lint/suspicious/noExplicitAny: test fixtures are mutated freely
const raw = (file: string): any => parse(readFileSync(configPath(file), "utf8"));

const parseLedger = (r: unknown) => parseConfig(r, ledgerSchema, "ledger.yaml");
const parseCategories = (r: unknown) => parseConfig(r, categoriesSchema, "categories.yaml");
const parseQuicklog = (r: unknown) => parseConfig(r, quicklogSchema, "quicklog.yaml");

function realConfig(): AppConfig {
  return {
    ledger: parseLedger(raw("ledger.yaml")),
    categories: parseCategories(raw("categories.yaml")),
    quicklog: parseQuicklog(raw("quicklog.yaml")),
    reconcile: parseConfig(raw("reconcile.yaml"), reconcileSchema, "reconcile.yaml"),
    ingestion: parseConfig(raw("ingestion.yaml"), ingestionSchema, "ingestion.yaml"),
    categorise: parseConfig(raw("categorise.yaml"), categoriseSchema, "categorise.yaml"),
    reminders: parseConfig(raw("reminders.yaml"), remindersSchema, "reminders.yaml"),
    budgets: parseConfig(raw("budgets.example.yaml"), budgetsSchema, "budgets.example.yaml"),
    bills: parseConfig(raw("bills.example.yaml"), billsSchema, "bills.example.yaml"),
  };
}

describe("real config files", () => {
  it("load and agree with each other", () => {
    const cfg = loadAppConfig();
    expect(cfg.ledger.display_timezone).toBe("Asia/Kolkata");
    expect(cfg.ledger.payment_methods).toContain("cash");
    expect(cfg.quicklog.default_payment_method).toBe("upi");
  });

  it("keep money limits as integer paise within safe range", () => {
    const { limits } = loadAppConfig().ledger;
    expect(limits.max_amount_paise).toBe(100_000_000); // ₹10,00,000
    expect(Number.isSafeInteger(limits.max_amount_paise)).toBe(true);
  });

  it("route cash to the cash account and everything else to the bank", () => {
    const { ledger } = loadAppConfig();
    expect(accountForMethod(ledger, "cash")).toBe("cash");
    expect(accountForMethod(ledger, "upi")).toBe("sbi_savings");
    expect(accountForMethod(ledger, "card")).toBe("sbi_savings");
  });
});

describe("reconcile.yaml", () => {
  it("must name a bank account and real categories", () => {
    const cfg = realConfig();
    cfg.reconcile.account = "cash";
    cfg.reconcile.kind_categories.bank_charge = "nope";
    expect(() => crossValidate(cfg)).toThrow(/not a bank account[\s\S]*unknown category "nope"/);
  });

  it("can't link without asking further apart than it would ask", () => {
    const bad = { ...raw("reconcile.yaml"), auto_match_days: 4 };
    expect(() => parseConfig(bad, reconcileSchema, "reconcile.yaml")).toThrow(/window_days/);
  });
});

describe("flattenCategories", () => {
  it("lists parents first, children inherit kind and point at their parent", () => {
    const flat = flattenCategories(loadAppConfig().categories);
    const firstChild = flat.findIndex((c) => c.parentSlug !== null);
    expect(flat.slice(0, firstChild).every((c) => c.parentSlug === null)).toBe(true);
    expect(flat.slice(firstChild).every((c) => c.parentSlug !== null)).toBe(true);
    expect(flat.find((c) => c.slug === "electricity")).toMatchObject({
      parentSlug: "bills",
      kind: "expense",
    });
    expect(flat.find((c) => c.slug === "salary")).toMatchObject({
      parentSlug: "income",
      kind: "income",
    });
    expect(new Set(flat.map((c) => c.slug)).size).toBe(flat.length);
  });
});

describe("ledger.yaml validation", () => {
  it("rejects an invalid time zone", () => {
    const r = raw("ledger.yaml");
    r.display_timezone = "Asia/Bombayy";
    expect(() => parseLedger(r)).toThrow(/display_timezone: not a valid IANA time zone/);
  });

  it("rejects a non-integer amount limit", () => {
    const r = raw("ledger.yaml");
    r.limits.max_amount_paise = 100.5;
    expect(() => parseLedger(r)).toThrow(/limits.max_amount_paise/);
  });

  it("rejects min amount above max amount", () => {
    const r = raw("ledger.yaml");
    r.limits.min_amount_paise = r.limits.max_amount_paise + 1;
    expect(() => parseLedger(r)).toThrow(/must not exceed max_amount_paise/);
  });

  it("rejects an unknown default account", () => {
    const r = raw("ledger.yaml");
    r.default_account = "hdfc";
    expect(() => parseLedger(r)).toThrow(/unknown account "hdfc"/);
  });

  it("rejects method_accounts pointing at unknown methods or accounts", () => {
    const r = raw("ledger.yaml");
    r.method_accounts = { crypto: "cash", card: "nowhere" };
    expect(() => parseLedger(r)).toThrow(/unknown payment method "crypto"/);
    expect(() => parseLedger(r)).toThrow(/unknown account "nowhere"/);
  });

  it("rejects typos in key names (strict)", () => {
    const r = raw("ledger.yaml");
    r.week_start_on = "monday";
    expect(() => parseLedger(r)).toThrow(/Invalid config ledger.yaml/);
  });
});

describe("categories.yaml validation", () => {
  const bills = (r: ReturnType<typeof raw>) =>
    r.categories.find((c: { slug: string }) => c.slug === "bills");

  it("rejects duplicate slugs across levels", () => {
    const r = raw("categories.yaml");
    bills(r).children.push({ slug: "salary", name: "Oops", emoji: "x" });
    expect(() => parseCategories(r)).toThrow(/duplicate slug "salary"/);
  });

  it("rejects badly formed slugs", () => {
    const r = raw("categories.yaml");
    r.categories[0].slug = "Eating Out";
    expect(() => parseCategories(r)).toThrow(/lower_snake_case/);
  });

  it("rejects a third level of nesting", () => {
    const r = raw("categories.yaml");
    bills(r).children[0].children = [{ slug: "deep", name: "Deep", emoji: "x" }];
    expect(() => parseCategories(r)).toThrow(/Invalid config categories.yaml/);
  });

  it("needs both an expense and an income category", () => {
    const r = raw("categories.yaml");
    r.categories = r.categories.filter((c: { kind: string }) => c.kind === "expense");
    expect(() => parseCategories(r)).toThrow(/needs at least one income category/);
  });

  it("moves entries only out of removed categories and into existing ones", () => {
    const r = raw("categories.yaml");
    r.moved = { travel: "bills", old_one: "nowhere" };
    expect(() => parseCategories(r)).toThrow(/"travel" is still a category/);
    expect(() => parseCategories(r)).toThrow(/unknown category "nowhere"/);
  });
});

describe("quicklog.yaml validation", () => {
  it("rejects upper-case or multi-word entries", () => {
    const r = raw("quicklog.yaml");
    r.category_keywords.eating_out.push("Masala Chai");
    expect(() => parseQuicklog(r)).toThrow(/must be one lower-case word/);
  });

  it("rejects a keyword listed under two categories", () => {
    const r = raw("quicklog.yaml");
    r.category_keywords.groceries.push("chai");
    expect(() => parseQuicklog(r)).toThrow(/word "chai" appears more than once/);
  });

  it("rejects a word that is both a payment method and a category keyword", () => {
    const r = raw("quicklog.yaml");
    r.category_keywords.eating_out.push("cash");
    expect(() => parseQuicklog(r)).toThrow(/word "cash" is also in payment_methods/);
  });

  it("rejects a credit word that is also a payee marker", () => {
    const r = raw("quicklog.yaml");
    r.credit_words.push("from");
    expect(() => parseQuicklog(r)).toThrow(/word "from" is also used elsewhere/);
  });

  it("rejects a category keyword that is also a month, weekday or quantity", () => {
    for (const w of ["may", "friday", "ago", "kg"]) {
      const r = raw("quicklog.yaml");
      r.category_keywords.eating_out.push(w);
      expect(() => parseQuicklog(r)).toThrow(/is also in/);
    }
  });

  it("rejects a month or weekday out of range, and a one-word phrase", () => {
    const r = raw("quicklog.yaml");
    r.months.dec = 13;
    r.weekdays.sunday = 7;
    r.date_phrases = { parso: 2 };
    expect(() => parseQuicklog(r)).toThrow(/months/);
    expect(() => parseQuicklog(r)).toThrow(/weekdays/);
    expect(() => parseQuicklog(r)).toThrow(/date_phrases/);
  });

  it("allows a credit word to double as a category keyword", () => {
    expect(() => parseQuicklog(raw("quicklog.yaml"))).not.toThrow();
    expect(raw("quicklog.yaml").credit_words).toContain("salary");
  });
});

describe("crossValidate", () => {
  it("rejects a keyword pointing at an unknown category", () => {
    const cfg = realConfig();
    cfg.quicklog.category_keywords.biryani_fund = ["biryani"];
    expect(() => crossValidate(cfg)).toThrow(/unknown category "biryani_fund"/);
  });

  it("rejects quick-log payment methods the ledger doesn't know", () => {
    const cfg = realConfig();
    cfg.quicklog.payment_methods.wallet = ["paytmwallet"];
    cfg.quicklog.default_payment_method = "wallet";
    expect(() => crossValidate(cfg)).toThrow(/payment_methods: "wallet" is not in ledger.yaml/);
    expect(() => crossValidate(cfg)).toThrow(/default_payment_method: "wallet"/);
  });

  it("rejects a note limit longer than the whole quick-log message", () => {
    const cfg = realConfig();
    cfg.ledger.limits.max_note_chars = cfg.ledger.limits.max_quicklog_chars + 1;
    expect(() => crossValidate(cfg)).toThrow(/max_note_chars must not exceed/);
  });
});
