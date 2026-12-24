import { describe, expect, it } from "vitest";
import { type Answers, type GuessRules, guessCategory, type Waiting } from "../src/categorise";
import { loadAppConfig } from "../src/config";
import { categoriseSchema } from "../src/config/categorise";
import { createTextCategoriser } from "../src/ledger/quicklog";

const text = createTextCategoriser(loadAppConfig());

describe("merchant names", () => {
  it.each([
    ["Swiggy Ltd", null, "eating_out"],
    ["BLINKIT", null, "groceries"],
    ["Unknown Pvt", "swiggy.stores@bank", "eating_out"],
    ["UBER INDIA SYSTEMS", "uber-12@okaxis", "transport"],
    ["Sri Ram Medicines", null, "medicines"],
    // Whole words only.
    ["Nicola", null, null],
    ["SWIGG", null, null],
    // What comes after the @ is the payee's bank or app.
    ["Rohit Kumar", "rohit@airtel", null],
    // Not the names of categories.
    ["Family Store", null, null],
    ["Other Travel", null, null],
    // Two categories in one name.
    ["Milk and Medicine Shop", null, null],
    ["Milk & Bread", null, "groceries"],
    // An income keyword in a name says nothing about spending.
    ["Salary Wala", null, null],
    ["", null, null],
  ])("%s / %s: %s", (name, upiId, slug) => {
    expect(text.fromMerchant(name, upiId)).toBe(slug);
  });
});

describe("notes", () => {
  it.each([
    ["chai", "eating_out"],
    ["Movie tickets!", "entertainment"],
    ["electricity bills", "electricity"],
    ["personal care", "personal_care"],
    ["for you", null],
    ["", null],
  ])("%s: %s", (note, slug) => {
    expect(text.fromNote(note, "debit")).toBe(slug);
  });
});

describe("choosing a category", () => {
  const NOTE = 1;
  const MERCHANT = 2;
  const PAYEE = 3;
  const rules: GuessRules = {
    fromNote: (n) => (n === "makeup" ? NOTE : null),
    fromMerchant: (n) => (n === "Blinkit" ? MERCHANT : null),
    sureAfter: 3,
  };
  const entry = (over: Partial<Waiting> = {}): Waiting => ({
    direction: "debit",
    note: null,
    payee: { name: "Blinkit", upiId: null },
    ...over,
  });
  const answers = (count: number, categoryId: number | null = PAYEE): Answers => ({
    count,
    categoryId,
  });

  it("the note wins over memory and over the merchant's name", () => {
    expect(guessCategory(entry({ note: "makeup" }), answers(5), rules)).toEqual({
      categoryId: NOTE,
      method: "note",
      sure: true,
    });
  });

  it("the owner's answers win over the merchant's name, and are sure from three on", () => {
    const guess = (n: number) => guessCategory(entry({ note: "thanks" }), answers(n), rules);
    expect(guess(1)).toEqual({ categoryId: PAYEE, method: "payee", sure: false });
    expect(guess(2)?.sure).toBe(false);
    expect(guess(3)?.sure).toBe(true);
  });

  it("a payee with mixed answers is never guessed, not even by its name", () => {
    expect(guessCategory(entry(), answers(5, null), rules)).toBeNull();
  });

  it("the merchant's name is the last resort, and the owner checks it", () => {
    expect(guessCategory(entry(), undefined, rules)).toEqual({
      categoryId: MERCHANT,
      method: "merchant",
      sure: false,
    });
    expect(guessCategory(entry({ payee: null }), undefined, rules)).toBeNull();
  });

  it("money in uses memory only", () => {
    const refund = entry({ direction: "credit", note: "makeup" });
    expect(guessCategory(refund, undefined, rules)).toBeNull();
    expect(guessCategory(refund, answers(1), rules)?.method).toBe("payee");
  });
});

it("categorise.yaml: sure_after can't exceed look_back", () => {
  const parse = (look_back: number, sure_after: number) =>
    categoriseSchema.safeParse({ payee_memory: { look_back, sure_after } }).success;
  expect(parse(5, 5)).toBe(true);
  expect(parse(2, 3)).toBe(false);
});
