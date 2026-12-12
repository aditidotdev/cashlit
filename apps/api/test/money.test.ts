import { describe, expect, it } from "vitest";
import {
  formatPaise,
  paiseToDecimalString,
  parseAmountToPaise,
  sumToPaise,
} from "../src/ledger/money";

describe("parseAmountToPaise", () => {
  it.each([
    ["250", 25_000],
    ["250.5", 25_050],
    ["250.50", 25_050],
    ["0.01", 1],
    ["0.10", 10],
    ["0.20", 20], // 0.1 + 0.2 style inputs stay exact
    ["19.99", 1_999],
    ["1,250", 125_000],
    ["1,250.50", 125_050],
    ["1,25,000", 12_500_000],
    ["1,25,000.75", 12_500_075],
    ["1,250,000", 125_000_000],
    ["₹250", 25_000],
    ["₹ 250", 25_000],
    ["rs250", 25_000],
    ["Rs 60", 6_000],
    ["rs.250", 25_000],
    ["RS.1,250", 125_000],
    ["INR 99", 9_900],
    ["250/-", 25_000],
    ["75rs", 7_500],
    ["75 Rs.", 7_500],
    ["2k", 200_000],
    ["1.5k", 150_000],
    ["1.25K", 125_000],
    ["1.255k", 125_500],
    ["007", 700],
    ["  250  ", 25_000],
  ])("%s → %i paise", (input, paise) => {
    expect(parseAmountToPaise(input)).toBe(paise);
  });

  it.each([
    [""],
    ["abc"],
    ["-50"],
    ["+50"], // the sign is the parser's job, not money's
    ["250.555"], // fraction of a paisa
    ["1.2555k"],
    ["12,50"], // bad grouping
    [",250"],
    ["250."],
    [".50"],
    ["250 chai"],
    ["1e3"],
    ["2kk"],
    ["₹"],
    ["9".repeat(25)],
    ["99999999999999999"], // beyond safe integer range once in paise
  ])("rejects %j", (input) => {
    expect(parseAmountToPaise(input)).toBeNull();
  });

  it("never produces a non-integer", () => {
    for (const input of ["0.01", "0.07", "1.10", "33.33", "1.001k", "123456.78"]) {
      expect(Number.isInteger(parseAmountToPaise(input))).toBe(true);
    }
  });
});

describe("formatPaise", () => {
  it.each([
    [0, "₹0"],
    [1, "₹0.01"],
    [25_000, "₹250"],
    [25_050, "₹250.50"],
    [125_050, "₹1,250.50"],
    [12_500_000, "₹1,25,000"],
    [100_000_000, "₹10,00,000"],
    [-500, "-₹5"],
  ])("%i → %s", (paise, text) => {
    expect(formatPaise(paise)).toBe(text);
  });

  it("refuses non-integers", () => {
    expect(() => formatPaise(12.5)).toThrow();
  });
});

describe("paiseToDecimalString", () => {
  it.each([
    [0, "0.00"],
    [5, "0.05"],
    [125_050, "1250.50"],
    [-125_050, "-1250.50"],
  ])("%i → %s", (paise, text) => {
    expect(paiseToDecimalString(paise)).toBe(text);
  });
});

describe("sumToPaise", () => {
  it("converts Postgres bigint strings exactly", () => {
    expect(sumToPaise("125050")).toBe(125_050);
    expect(sumToPaise(null)).toBe(0);
    expect(() => sumToPaise("9007199254740993")).toThrow(/safe integer/);
  });
});
