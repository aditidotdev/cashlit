import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadAppConfig } from "../src/config";
import { createQuickLogParser } from "../src/ledger/quicklog";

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
      expect(result).toEqual({ ok: false, reason: c.error });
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
      expect(kinds.get(r.categorySlug as string)).toBe(
        r.direction === "debit" ? "expense" : "income",
      );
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
