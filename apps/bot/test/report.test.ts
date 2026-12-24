import { describe, expect, it, vi } from "vitest";
import type { DueNotification, Report } from "../src/api-client";
import { reminderText } from "../src/messages";
import { createReminderCheck } from "../src/notifier";
import { buttonData, fakeApi, NO_FILING } from "./helpers";

const food = { id: 2, slug: "eating_out", name: "Eating out", emoji: "🍕" };
const line = (category: typeof food | null, total: string) => ({
  category,
  totalPaise: 1,
  total,
  count: 1,
});
const report = (over: Partial<Report> = {}): Report => ({
  id: 1,
  kind: "weekly_report",
  summary: {
    period: "week",
    firstDay: "2026-12-14",
    lastDay: "2026-12-20",
    debit: {
      totalPaise: 300_000,
      total: "₹3,000",
      count: 9,
      byCategory: [line(food, "₹2,600"), line(null, "₹400")],
    },
    credit: { totalPaise: 0, total: "₹0", count: 0, byCategory: [] },
    moved: { totalPaise: 0, total: "₹0", count: 0 },
    count: 9,
  },
  change: { paise: 45_000, amount: "₹450" },
  budgets: [
    { category: food, spent: "₹5,200", budget: "₹5,000", percent: 104, over: "₹200" },
    {
      category: { ...food, name: "Groceries" },
      spent: "₹900",
      budget: "₹6,000",
      percent: 15,
      over: null,
    },
  ],
  coveredUpTo: "2026-12-12",
  filing: { arrived: 10, filed: 7, guessed: 8, corrected: 1 },
  toReview: 3,
  ...over,
});

describe("reports", () => {
  it("weekly: totals, change, budgets, filing and how far the bank data reaches", () => {
    expect(reminderText(report())).toBe(
      [
        "📅 Week of 14–20 Dec",
        "",
        "💸 Spent ₹3,000 · 9 entries",
        "🍕 Eating out — ₹2,600",
        "❔ No category — ₹400",
        "",
        "Spending: ₹450 more than the week before",
        "",
        "🎯 Budgets for December 2026 so far",
        "🔴 🍕 Eating out: ₹5,200 of ₹5,000 (₹200 over)",
        "• 🍕 Groceries: ₹900 of ₹6,000 (15%)",
        "",
        "🤖 I filed 7 of 10 entries myself (70%), 1 corrected",
        "🏦 Your bank statements reach 12 Dec: later payments you didn't log are missing.",
      ].join("\n"),
    );
  });

  it("monthly, with nothing to compare, no budgets and full bank data", () => {
    const text = reminderText(
      report({
        kind: "monthly_report",
        summary: {
          ...report().summary,
          period: "month",
          firstDay: "2026-11-01",
          lastDay: "2026-11-30",
        },
        change: null,
        budgets: [],
        filing: NO_FILING,
      }),
    );
    expect(text).toMatch(/^📅 November 2026\n/);
    expect(text).toMatch(/Checked against your bank statement\.$/);
    expect(text).not.toMatch(/Spending:|Budgets|I filed/);
  });

  it.each([
    [{ paise: -1, amount: "₹0.01" }, "₹0.01 less than the week before"],
    [{ paise: 0, amount: "₹0" }, "the same as the week before"],
  ])("change %j", (change, expected) => {
    expect(reminderText(report({ change }))).toContain(expected);
  });

  it("carry a button to the review only when something is open", async () => {
    const sentWith = async (toReview: number) => {
      const send = vi.fn(async (_text: string, _keyboard?: unknown): Promise<unknown> => undefined);
      const api = fakeApi({ getDueNotifications: async () => [report({ toReview })] });
      const logger = { info: vi.fn(), warn: vi.fn() } as never;
      await createReminderCheck({ api, send, logger })();
      return send.mock.calls[0]?.[1];
    };
    expect(buttonData({ reply_markup: await sentWith(3) })).toEqual(["rs"]);
    expect(await sentWith(0)).toBeUndefined();
  });
});

describe("budget alerts", () => {
  const alert = (level: "warn" | "over", percent: number): DueNotification => ({
    id: 2,
    kind: "budget_alert",
    category: food,
    spent: "₹3,600",
    budget: "₹5,000",
    percent,
    over: null,
    level,
    day: "2026-12-12",
  });
  it("say how much is gone, by when", () => {
    expect(reminderText(alert("warn", 72))).toBe(
      "🟠 🍕 Eating out: 72% of the budget used by 12 Dec (₹3,600 of ₹5,000 this month).",
    );
    expect(reminderText(alert("over", 101))).toContain("the budget is used up");
  });
});

describe("bills", () => {
  it.each([
    [3, "🧾 Rent (₹15,000) is due on 5 Jan, in 3 days."],
    [1, "🧾 Rent (₹15,000) is due on 5 Jan, tomorrow."],
    [0, "🧾 Rent (₹15,000) is due today."],
    [-2, "🧾 Rent (₹15,000) was due on 5 Jan."],
  ])("%i days left", (daysLeft, expected) => {
    const bill = { id: 3, kind: "bill_due" as const, name: "Rent", amount: "₹15,000" };
    expect(reminderText({ ...bill, dueDay: "2027-01-05", daysLeft })).toBe(expected);
  });
});
