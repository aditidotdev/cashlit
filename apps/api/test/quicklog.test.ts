import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { flattenCategories, kindFits, loadAppConfig } from "../src/config";
import { createPartsParser, createQuickLogParser } from "../src/ledger/quicklog";

interface Case {
  input: string;
  error?: string;
  amount?: number;
  direction?: "debit" | "credit";
  method?: string;
  category?: string;
  payee?: string;
  note?: string;
  occurred_at?: string;
  parts?: [amount: number, category: string | null, label: string][];
  sums?: [parts: number, total: number];
}

const NOW = new Date("2026-12-13T08:30:00Z"); // Sunday 13 Dec 2026, 14:00 IST
const here = dirname(fileURLToPath(import.meta.url));
const { cases } = parse(readFileSync(join(here, "quicklog.cases.yaml"), "utf8")) as {
  cases: Case[];
};
const config = loadAppConfig();
const parseQuickLog = createQuickLogParser(config);

describe("quick-log cases (quicklog.cases.yaml)", () => {
  it("has at least 30 cases (Stage 1 needs 20)", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it.each(cases.map((c) => [c.input, c] as const))("%j", (_input, c) => {
    const result = parseQuickLog(c.input, NOW);
    if (c.error) {
      expect(result).toEqual({
        ok: false,
        reason: c.error,
        ...(c.sums && { sums: { partsPaise: c.sums[0], totalPaise: c.sums[1] } }),
      });
      return;
    }
    expect(result).toEqual({
      ok: true,
      amountPaise: c.amount,
      direction: c.direction ?? "debit",
      paymentMethod: c.method ?? "upi",
      categorySlug: c.category ?? null,
      payeeName: c.payee ?? null,
      note: c.note ?? null,
      occurredAt: c.occurred_at ? new Date(c.occurred_at) : NOW,
      parts: (c.parts ?? []).map(([amountPaise, categorySlug, label]) => ({
        amountPaise,
        categorySlug,
        label,
      })),
    });
  });
});

describe("quick-log parser edges", () => {
  it("rejects text over the configured limit", () => {
    const limit = config.ledger.limits.max_quicklog_chars;
    expect(parseQuickLog(`250 ${"x".repeat(limit)}`, NOW)).toEqual({
      ok: false,
      reason: "too_long",
    });
    expect(parseQuickLog(`250 ${"x".repeat(limit - 4)}`, NOW).ok).toBe(true);
  });

  it("every category it picks exists and fits the direction", () => {
    const kinds = new Map(
      config.categories.categories.flatMap((p) => [
        [p.slug, p.kind] as const,
        ...p.children.map((c) => [c.slug, p.kind] as const),
      ]),
    );
    for (const c of cases.filter((x) => x.category)) {
      const r = parseQuickLog(c.input, NOW);
      if (!r.ok) throw new Error(`case ${c.input} failed`);
      expect(kindFits(kinds.get(r.categorySlug as string) as string, r.direction)).toBe(true);
    }
  });

  const typed = flattenCategories(config.categories).flatMap((c) =>
    c.name.split(/[/&,]/).map((name) => [name.trim(), c.slug, c.kind] as const),
  );
  it.each(typed)("the name %j picks %s in any case", (name, slug, kind) => {
    const sign = kind === "income" ? "+" : "";
    for (const text of [name, name.toLowerCase(), name.toUpperCase()]) {
      expect(parseQuickLog(`${sign}250 ${text}`, NOW)).toMatchObject({ categorySlug: slug });
    }
  });

  it("caps a payee at three words", () => {
    const r = parseQuickLog("got 100 from Anil Kumar Sharma Verma", NOW);
    expect(r).toMatchObject({ payeeName: "Anil Kumar Sharma", note: "Verma" });
  });

  it("treats look-alike full-width digits like normal ones (NFKC)", () => {
    expect(parseQuickLog("２５０ chai", NOW)).toMatchObject({ ok: true, amountPaise: 25_000 });
  });

  it("is deterministic and doesn't keep state between calls", () => {
    const a = parseQuickLog("got 5000 from papa", NOW);
    parseQuickLog("250 chai cash yesterday", NOW);
    expect(parseQuickLog("got 5000 from papa", NOW)).toEqual(a);
  });
});

describe("parts of a known total (the Split button)", () => {
  const parseParts = createPartsParser(config);
  const split = [
    { amountPaise: 30_000, categorySlug: "eating_out", label: "food" },
    { amountPaise: 20_000, categorySlug: "personal_care", label: "makeup" },
  ];

  it.each([
    "300 food 200 makeup",
    "food 300 makeup 200",
    "300 food, rest makeup",
    "food 300 rest makeup",
    "500 300 food 200 makeup",
    "500 blinkit 300 food 200 makeup",
    "500 blinkit food 300 makeup 200",
  ])("%j", (text) => {
    expect(parseParts(text, 50_000)).toEqual({ ok: true, parts: split });
  });

  it("keeps a label of several words written before its number", () => {
    expect(parseParts("face cream 200 milk 300", 50_000)).toMatchObject({
      parts: [{ label: "face cream" }, { label: "milk", categorySlug: "groceries" }],
    });
  });

  it("can't read a total it wasn't asked about", () => {
    const sums = { partsPaise: 50_000, totalPaise: 60_000 };
    expect(parseParts("300 food 200 makeup", 60_000)).toEqual({
      ok: false,
      reason: "parts_mismatch",
      sums,
    });
  });

  it.each([
    ["", "empty"],
    ["x".repeat(201), "too_long"],
    ["food", "too_few_parts"],
    ["500 food", "too_few_parts"],
    ["300 200", "multiple_amounts"],
    ["rest food rest makeup", "multiple_amounts"],
    ["500 food 0 makeup", "amount_out_of_range"],
    ["500 food rest makeup", "nothing_left"],
  ])("refuses %j: %s", (text, reason) => {
    expect(parseParts(text, 50_000)).toMatchObject({ ok: false, reason });
  });
});
