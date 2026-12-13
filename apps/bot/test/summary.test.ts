import { describe, expect, it } from "vitest";
import { ApiError, type Summary } from "../src/api-client";
import { COMMANDS } from "../src/handlers/commands";
import { periodTitle, SUMMARY_API_DOWN, summaryText, transactionText } from "../src/messages";
import { fakeApi, message, NOW, OWNER, setup, tx } from "./helpers";

const empty = { totalPaise: 0, total: "₹0", count: 0, byCategory: [] };
const food = { id: 1, slug: "food", name: "Food", emoji: "🍽️" };
const transport = { id: 2, slug: "transport", name: "Transport", emoji: "🚕" };
const income = { id: 13, slug: "income", name: "Income", emoji: "💰" };

function summary(over: Partial<Summary> = {}): Summary {
  return {
    period: "today",
    firstDay: "2026-12-13",
    lastDay: "2026-12-13",
    debit: empty,
    credit: empty,
    moved: { totalPaise: 0, total: "₹0", count: 0 },
    count: 0,
    ...over,
  };
}

describe("periodTitle", () => {
  it.each([
    [{ period: "today", firstDay: "2026-12-13", lastDay: "2026-12-13" }, "Today · Sun, 13 Dec"],
    [{ period: "week", firstDay: "2026-12-07", lastDay: "2026-12-13" }, "This week · 7–13 Dec"],
    [
      { period: "week", firstDay: "2026-12-28", lastDay: "2027-01-03" },
      "This week · 28 Dec – 3 Jan",
    ],
    [{ period: "month", firstDay: "2026-12-01", lastDay: "2026-12-31" }, "December 2026"],
  ] as const)("%o → %s", (s, title) => {
    expect(periodTitle(s)).toBe(title);
  });
});

describe("summaryText", () => {
  it("says so when nothing is logged", () => {
    expect(summaryText(summary())).toBe("📅 Today · Sun, 13 Dec\nNothing logged yet.");
  });

  it("lists spending by category, largest first as the API sent it, then money in", () => {
    const text = summaryText(
      summary({
        period: "week",
        firstDay: "2026-12-07",
        lastDay: "2026-12-13",
        debit: {
          totalPaise: 345_000,
          total: "₹3,450",
          count: 12,
          byCategory: [
            { category: food, totalPaise: 124_000, total: "₹1,240", count: 7 },
            { category: transport, totalPaise: 76_000, total: "₹760", count: 4 },
            { category: null, totalPaise: 45_000, total: "₹450", count: 1 },
          ],
        },
        credit: {
          totalPaise: 500_000,
          total: "₹5,000",
          count: 1,
          byCategory: [{ category: income, totalPaise: 500_000, total: "₹5,000", count: 1 }],
        },
        count: 13,
      }),
    );
    expect(text).toBe(
      [
        "📅 This week · 7–13 Dec",
        "",
        "💸 Spent ₹3,450 · 12 entries",
        "🍽️ Food — ₹1,240",
        "🚕 Transport — ₹760",
        "❔ No category — ₹450",
        "",
        "💰 Received ₹5,000 · 1 entry",
        "💰 Income — ₹5,000",
        "",
        "Tip: tap ✏️ Edit → 🏷️ Category under an entry to file it.",
      ].join("\n"),
    );
  });

  it("only money in: spent is ₹0, no tip", () => {
    const text = summaryText(
      summary({
        credit: {
          totalPaise: 500_000,
          total: "₹5,000",
          count: 1,
          byCategory: [{ category: income, totalPaise: 500_000, total: "₹5,000", count: 1 }],
        },
        count: 1,
      }),
    );
    expect(text).toContain("💸 Spent ₹0 · 0 entries");
    expect(text).toContain("💰 Received ₹5,000 · 1 entry");
    expect(text).not.toContain("Tip:");
  });

  it("shows transfers on their own line, outside spent and received", () => {
    const text = summaryText(
      summary({ moved: { totalPaise: 200_000, total: "₹2,000", count: 1 }, count: 1 }),
    );
    expect(text.split("\n")).toEqual([
      "📅 Today · Sun, 13 Dec",
      "",
      "💸 Spent ₹0 · 0 entries",
      "",
      "🔄 Moved ₹2,000 · 1 entry (not counted above)",
    ]);
  });

  it("carries only categories and totals (nothing that could be a note or payee)", () => {
    const text = summaryText(
      summary({
        debit: {
          totalPaise: 25_000,
          total: "₹250",
          count: 1,
          byCategory: [{ category: food, totalPaise: 25_000, total: "₹250", count: 1 }],
        },
        count: 1,
      }),
    );
    expect(text.split("\n")).toEqual([
      "📅 Today · Sun, 13 Dec",
      "",
      "💸 Spent ₹250 · 1 entry",
      "🍽️ Food — ₹250",
    ]);
  });
});

describe("transactionText for a transfer", () => {
  it("says the money moved, not that it was spent or received", () => {
    const category = {
      id: 44,
      slug: "cash_withdrawal",
      name: "Cash withdrawal",
      emoji: "🏧",
      kind: "transfer" as const,
      parentId: 43,
    };
    expect(transactionText(tx({ category }), NOW).split("\n")[0]).toBe(
      "🔄 ₹250 moved out (not counted as spending)",
    );
    expect(transactionText(tx({ category, direction: "credit" }), NOW).split("\n")[0]).toBe(
      "🔄 ₹250 moved in (not counted as income)",
    );
  });
});

describe("/today /week /month", () => {
  it.each(["today", "week", "month"] as const)(
    "/%s asks the API for that period",
    async (period) => {
      const { bot, sent, api } = setup();
      await bot.handleUpdate(message(OWNER, `/${period}`));
      expect(api.getSummary).toHaveBeenCalledWith(period);
      expect(api.quickLog).not.toHaveBeenCalled();
      expect(String(sent[0]?.payload.text)).toContain("Nothing logged yet.");
    },
  );

  it("says the API is unreachable instead of failing silently", async () => {
    const { bot, sent } = setup(
      fakeApi({
        getSummary: async () => {
          throw new ApiError("API unreachable: TypeError");
        },
      }),
    );
    await bot.handleUpdate(message(OWNER, "/month"));
    expect(sent[0]?.payload.text).toBe(SUMMARY_API_DOWN);
  });

  it("a summary doesn't disturb a pending edit", async () => {
    const { bot, api } = setup();
    await bot.handleUpdate({
      update_id: 1,
      callback_query: {
        id: "1",
        chat_instance: "c",
        from: { id: OWNER, is_bot: false, first_name: "X" },
        data: "ef:0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69:amount",
        message: {
          message_id: 5,
          date: 1,
          chat: { id: OWNER, type: "private", first_name: "X" },
          text: "x",
        },
      },
    } as never);
    await bot.handleUpdate(message(OWNER, "/today"));
    await bot.handleUpdate(message(OWNER, "300"));
    expect(api.updateTransaction).toHaveBeenCalledWith("0b6c5a3e-6f1d-4c1e-9a43-1f2d3c4b5a69", {
      amountText: "300",
    });
  });

  it("all summary commands are in the Telegram command menu", () => {
    expect(COMMANDS.map((c) => c.command)).toEqual(
      expect.arrayContaining(["today", "week", "month", "help", "cancel", "start"]),
    );
  });
});
