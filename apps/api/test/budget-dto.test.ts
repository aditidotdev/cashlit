import { describe, expect, it } from "vitest";
import { budgetDto } from "../src/routes/notifications";

describe("budgetDto", () => {
  const status = (spentPaise: number) => ({
    category: { id: 1, slug: "food", name: "Food", emoji: "🍽️" },
    spentPaise,
    budgetPaise: 500_000,
    percent: 0,
  });

  it.each([
    [499_999, null],
    [500_000, null],
    [520_000, "₹200"],
    [500_050, "₹0.50"],
  ])("%i paise spent of ₹5,000 → over %s", (spent, over) => {
    expect(budgetDto(status(spent)).over).toBe(over);
  });
});
