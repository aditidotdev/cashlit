import { describe, expect, it, vi } from "vitest";
import type { ApiClient, Budgets } from "../src/api-client";
import { decode, encode, type PlanAction } from "../src/callback-data";
import { COMMANDS } from "../src/handlers/commands";
import { billLine, billWhen } from "../src/messages";
import {
  BILL_ID,
  bill,
  buttonData,
  buttons,
  fakeApi,
  message,
  OWNER,
  press,
  type Sent,
  setup,
} from "./helpers";

const text = (s: Sent | undefined) => String(s?.payload.text ?? "");
const of = (sent: Sent[], method: string) => sent.filter((s) => s.method === method);
const toast = (sent: Sent[]) => of(sent, "answerCallbackQuery")[0]?.payload.text;
const last = (sent: Sent[]) => text(sent.filter((s) => s.method !== "answerCallbackQuery").at(-1));
const say = (t: string) => message(OWNER, t);
const tap = (a: PlanAction) => press(encode(a));

const FOOD_BUDGET: Budgets = {
  month: { firstDay: "2026-12-01", lastDay: "2026-12-31" },
  budgets: [
    {
      category: { id: 1, slug: "food", name: "Food", emoji: "🍽️" },
      spent: "₹2,800",
      budget: "₹10,000",
      percent: 28,
      over: null,
    },
  ],
};

describe("plan buttons", () => {
  it("round-trip and fit in 64 bytes", () => {
    const actions: PlanAction[] = [
      { type: "budgetList" },
      { type: "budgetAdd" },
      { type: "budgetPick", categoryId: 12 },
      { type: "billList" },
      { type: "billAdd" },
      { type: "billEdit", billId: BILL_ID },
      { type: "billField", billId: BILL_ID, field: "months" },
      { type: "billRemove", billId: BILL_ID },
      { type: "billRestore", billId: BILL_ID },
      { type: "billNotice", days: 20 },
      { type: "billNoAmount" },
      { type: "billMonth", month: 0 },
      { type: "billMonth", month: 12 },
      { type: "billMonthsDone" },
    ];
    for (const a of actions) expect(decode(encode(a))).toEqual(a);
    for (const bad of ["bl:n:21", "bl:m:13", "bg:e:0", "bl:f:x:name", "bl:e:"]) {
      expect(decode(bad)).toBeNull();
    }
  });

  it("are listed as commands", () => {
    expect(COMMANDS.map((c) => c.command)).toEqual(expect.arrayContaining(["budgets", "bills"]));
  });
});

describe("/budgets", () => {
  it("lists this month's budgets with a button each", async () => {
    const { bot, sent } = setup(fakeApi({ getBudgets: async () => FOOD_BUDGET }));
    await bot.handleUpdate(say("/budgets"));
    expect(text(sent[0])).toBe("💰 Budgets, December 2026\n• 🍽️ Food: ₹2,800 of ₹10,000 (28%)");
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["✏️ 🍽️ Food"], ["➕ Add budget"]]);
  });

  it("adds one: a category without a budget, then a typed amount", async () => {
    const api = fakeApi({ getBudgets: vi.fn(async () => FOOD_BUDGET) });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "budgetAdd" }));
    // Only top-level spending categories that have no budget yet.
    expect(buttons(of(sent, "editMessageText")[0]?.payload ?? {})).toEqual([
      ["💇 Personal care"],
      ["⬅️ Back"],
    ]);
    await bot.handleUpdate(tap({ type: "budgetPick", categoryId: 8 }));
    expect(last(sent)).toContain("How much a month for 💇 Personal care?");
    expect(last(sent)).not.toContain("0 removes");
    await bot.handleUpdate(say("lots"));
    expect(last(sent)).toContain("Send an amount like 5000");
    await bot.handleUpdate(say("2.5k"));
    expect(api.setBudget).toHaveBeenCalledWith(8, 250_000);
    expect(last(sent)).toMatch(/^✅ Saved\n💰 Budgets/);
    // The step is over: the next message is a quick log again.
    await bot.handleUpdate(say("250 chai"));
    expect(api.quickLog).toHaveBeenCalled();
  });

  it("0 removes a budget", async () => {
    const api = fakeApi({ getBudgets: async () => FOOD_BUDGET });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "budgetPick", categoryId: 1 }));
    expect(last(sent)).toContain("0 removes the budget");
    await bot.handleUpdate(say("0"));
    expect(api.removeBudget).toHaveBeenCalledWith(1);
    expect(api.setBudget).not.toHaveBeenCalled();
  });

  it("keeps asking when the API refuses the amount", async () => {
    const api = fakeApi({
      setBudget: vi.fn<ApiClient["setBudget"]>(async () => ({
        kind: "invalid",
        field: "amountPaise",
      })),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "budgetPick", categoryId: 1 }));
    await bot.handleUpdate(say("99999999k"));
    expect(last(sent)).toContain("too large");
    await bot.handleUpdate(say("/cancel"));
    expect(last(sent)).toBe("Cancelled. Nothing was changed.");
  });

  it("refuses sub-categories and income", async () => {
    const { bot, sent } = setup();
    await bot.handleUpdate(tap({ type: "budgetPick", categoryId: 16 }));
    expect(toast(sent)).toBe("That button is no longer valid");
  });
});

describe("/bills", () => {
  it("lists bills with edit and remove buttons", async () => {
    const rent = bill({ amountPaise: 1_500_000, amount: "₹15,000" } as never);
    const { bot, sent } = setup(fakeApi({ listBills: async () => [rent] }));
    await bot.handleUpdate(say("/bills"));
    expect(text(sent[0])).toBe(
      "🧾 Bills\n🧾 Rent, ₹15000: the 5th of every month. Reminder 2 days before. Next: 5 Jan",
    );
    expect(buttons(sent[0]?.payload ?? {})).toEqual([["✏️ Rent", "🗑️"], ["➕ Add bill"]]);
  });

  it("adds one step by step and saves only at the end", async () => {
    const api = fakeApi();
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "billAdd" }));
    expect(last(sent)).toContain("What is the bill called?");
    await bot.handleUpdate(say("Card 1234567890"));
    expect(last(sent)).toContain("without long numbers");
    await bot.handleUpdate(say("Insurance"));
    expect(last(sent)).toContain("Which day of the month");
    await bot.handleUpdate(say("32"));
    expect(last(sent)).toContain("1 to 31");
    await bot.handleUpdate(say("20th"));
    expect(buttonData(sent.at(-1)?.payload ?? {})).toContain("bl:n:7");
    await bot.handleUpdate(tap({ type: "billNotice", days: 7 }));
    expect(last(sent)).toContain("How much is it?");
    await bot.handleUpdate(say("12k"));
    await bot.handleUpdate(tap({ type: "billMonth", month: 3 }));
    await bot.handleUpdate(tap({ type: "billMonth", month: 9 }));
    await bot.handleUpdate(tap({ type: "billMonth", month: 3 }));
    await bot.handleUpdate(tap({ type: "billMonth", month: 6 }));
    expect(api.addBill).not.toHaveBeenCalled();
    await bot.handleUpdate(tap({ type: "billMonthsDone" }));
    expect(api.addBill).toHaveBeenCalledWith({
      name: "Insurance",
      day: 20,
      noticeDays: 7,
      amountPaise: 1_200_000,
      months: [6, 9],
    });
    expect(last(sent)).toMatch(/^✅ Saved\n🧾 Insurance/);
  });

  it("no fixed amount and every month", async () => {
    const api = fakeApi();
    const { bot } = setup(api);
    await bot.handleUpdate(tap({ type: "billAdd" }));
    await bot.handleUpdate(say("Phone"));
    await bot.handleUpdate(say("1"));
    await bot.handleUpdate(say("0"));
    await bot.handleUpdate(tap({ type: "billNoAmount" }));
    await bot.handleUpdate(tap({ type: "billMonth", month: 0 }));
    expect(api.addBill).toHaveBeenCalledWith({
      name: "Phone",
      day: 1,
      noticeDays: 0,
      amountPaise: null,
      months: null,
    });
  });

  it("/cancel in the middle saves nothing", async () => {
    const api = fakeApi();
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "billAdd" }));
    await bot.handleUpdate(say("Rent"));
    await bot.handleUpdate(say("/cancel"));
    expect(last(sent)).toBe("Cancelled. Nothing was changed.");
    await bot.handleUpdate(tap({ type: "billNotice", days: 2 }));
    expect(toast(sent.slice(-1))).toBe("That step is over. /bills to start again.");
    expect(api.addBill).not.toHaveBeenCalled();
  });

  it("changes one field of a bill", async () => {
    const api = fakeApi({ listBills: async () => [bill()] });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "billEdit", billId: BILL_ID }));
    expect(text(of(sent, "editMessageText")[0])).toContain("What should change?");
    await bot.handleUpdate(tap({ type: "billField", billId: BILL_ID, field: "day" }));
    await bot.handleUpdate(say("7"));
    expect(api.updateBill).toHaveBeenCalledWith(BILL_ID, { day: 7 });
    await bot.handleUpdate(tap({ type: "billField", billId: BILL_ID, field: "amount" }));
    await bot.handleUpdate(tap({ type: "billNoAmount" }));
    expect(api.updateBill).toHaveBeenLastCalledWith(BILL_ID, { amountPaise: null });
  });

  it("asks again for a field the API refuses", async () => {
    const api = fakeApi({
      listBills: async () => [bill()],
      updateBill: vi.fn<ApiClient["updateBill"]>(async () => ({ kind: "invalid", field: "name" })),
    });
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "billField", billId: BILL_ID, field: "name" }));
    await bot.handleUpdate(say("Rent"));
    expect(last(sent)).toContain("Send a name");
    await bot.handleUpdate(say("Flat rent"));
    expect(api.updateBill).toHaveBeenCalledTimes(2);
  });

  it("removes a bill with an undo button", async () => {
    const api = fakeApi();
    const { bot, sent } = setup(api);
    await bot.handleUpdate(tap({ type: "billRemove", billId: BILL_ID }));
    expect(api.removeBill).toHaveBeenCalledWith(BILL_ID);
    expect(toast(sent)).toBe("Removed 🗑️");
    const edited = of(sent, "editMessageText")[0];
    expect(text(edited)).toContain("Removed Rent.");
    expect(buttonData(edited?.payload ?? {})).toContain(`bl:r:${BILL_ID}`);
  });
});

describe("bill wording", () => {
  it("days and months", () => {
    expect(billWhen({ day: 31, months: null })).toBe("the last day of every month");
    expect(billWhen({ day: 1, months: [3, 9] })).toBe("the 1st of Mar, Sep");
    expect(billWhen({ day: 22, months: [12] })).toBe("the 22nd of Dec");
    expect(billWhen({ day: 13, months: null })).toBe("the 13th of every month");
    expect(billLine(bill({ noticeDays: 0 }))).toContain("Reminder on the day");
  });
});
