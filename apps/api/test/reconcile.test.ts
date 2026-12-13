import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { createCipher } from "../src/crypto";
import { checkStatement, lineIdentities, StatementRejected } from "../src/reconcile/chain";
import { coverageGaps, coveredUpTo, isFullyCovered } from "../src/reconcile/coverage";
import { dayOf, daysBetween, isDay, noonOf, shiftDay } from "../src/reconcile/days";
import { type MatchItem, matchLines } from "../src/reconcile/match";
import { bankAccount } from "./helpers/bank-file";

const IST = "Asia/Kolkata";
const rules = loadAppConfig().reconcile;

describe("days", () => {
  it("accepts only real calendar days", () => {
    expect(["2026-12-13", "2028-02-29"].every(isDay)).toBe(true);
    expect(["2026-02-29", "2026-13-01", "13-12-2026", ""].some(isDay)).toBe(false);
  });
  it("does date maths across months and years", () => {
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
  });
  it("uses the day in India, and noon for lines without a time", () => {
    expect(dayOf(new Date("2026-12-12T18:30:00Z"), IST)).toBe("2026-12-13");
    expect(noonOf("2026-12-13", IST).toISOString()).toBe("2026-12-13T06:30:00.000Z");
  });
});

describe("matchLines", () => {
  const item = (day: number, rupees = 20, refNo: string | null = null): MatchItem => ({
    day: `2026-12-${String(day).padStart(2, "0")}`,
    direction: "debit",
    amountPaise: rupees * 100,
    refNo,
  });
  const run = (lines: MatchItem[], entries: MatchItem[]) =>
    matchLines(lines, entries, { autoDays: 1, windowDays: 3 }).map((m) => [
      m.line,
      m.entry,
      m.certain,
    ]);

  it.each([
    [0, true],
    [1, true],
    [2, false],
    [3, false],
  ])("%i days apart → certain: %s, in either direction", (apart, certain) => {
    expect(run([item(10)], [item(10 + apart)])).toEqual([[0, 0, certain]]);
    expect(run([item(10)], [item(10 - apart)])).toEqual([[0, 0, certain]]);
  });

  it("never matches 4 days apart, another amount or another direction", () => {
    expect(run([item(10)], [item(14)])).toEqual([]);
    expect(run([item(10)], [item(10, 21)])).toEqual([]);
    expect(run([item(10)], [{ ...item(10), direction: "credit" }])).toEqual([]);
  });

  it("the same reference number matches however far apart", () => {
    expect(run([item(10, 20, "A")], [item(1, 20, "A")])).toEqual([[0, 0, true]]);
  });

  it("different reference numbers never match", () => {
    expect(run([item(10, 20, "A")], [item(10, 20, "B")])).toEqual([]);
  });

  it("prefers the entry with the reference over a closer one", () => {
    expect(run([item(10, 20, "A")], [item(10), item(12, 20, "A")])).toEqual([[0, 1, true]]);
  });

  it("two equal payments on one day are two pairs; a third line stays unmatched", () => {
    expect(run([item(10), item(10), item(10)], [item(10), item(10)])).toHaveLength(2);
  });

  it("daily teas pair day by day and don't shift to squeeze in one more pair", () => {
    expect(run([item(1), item(2), item(3)], [item(2), item(3)])).toEqual([
      [1, 0, true],
      [2, 1, true],
    ]);
  });

  it("pairs as many as possible, then by the smallest distance", () => {
    expect(run([item(10), item(12)], [item(11), item(14)])).toEqual([
      [0, 0, true],
      [1, 1, false],
    ]);
    expect(run([item(10)], [item(8), item(11)])).toEqual([[0, 1, true]]);
  });
});

describe("checkStatement", () => {
  const bank = bankAccount([
    ["2026-12-01", -250],
    ["2026-12-02", 5000.5],
    ["2026-12-05", -20],
  ]);
  const good = () => structuredClone(bank.file("2026-12-01", "2026-12-10"));
  const reject = (change: (s: ReturnType<typeof good>) => void, today = "2026-12-14") => {
    const s = good();
    change(s);
    try {
      checkStatement(s, rules, today);
    } catch (err) {
      expect(err).toBeInstanceOf(StatementRejected);
      return [(err as StatementRejected).code, (err as StatementRejected).row];
    }
    return "accepted";
  };
  // biome-ignore lint/style/noNonNullAssertion: the fixture has three lines
  const line = (s: ReturnType<typeof good>, i: number) => s.lines[i]!;

  it("accepts a consistent statement, also without any lines", () => {
    expect(reject(() => {})).toBe("accepted");
    expect(() =>
      checkStatement(bank.file("2026-12-06", "2026-12-10"), rules, "2026-12-14"),
    ).not.toThrow();
  });

  it("rejects anything that doesn't add up, naming the row", () => {
    expect(
      reject((s) => {
        line(s, 1).amountPaise += 1;
      }),
    ).toEqual(["balance_chain", 8]);
    expect(reject((s) => void s.lines.splice(1, 1))).toEqual(["balance_chain", 9]);
    expect(reject((s) => void s.lines.pop())).toEqual(["closing_differs", undefined]);
    expect(
      reject((s) => {
        s.openingPaise += 1;
      }),
    ).toEqual(["balance_chain", 7]);
    expect(
      reject((s) => {
        line(s, 0).amountPaise = 0.5;
      }),
    ).toEqual(["bad_amount", 7]);
    expect(
      reject((s) => {
        line(s, 2).date = "2026-12-11";
      }),
    ).toEqual(["date_outside_period", 9]);
    expect(
      reject((s) => {
        s.periodStart = "2026-12-11";
      }),
    ).toEqual(["bad_period", undefined]);
    expect(reject(() => {}, "2026-12-09")).toEqual(["bad_period", undefined]); // in the future
  });
});

describe("lineIdentities", () => {
  it("tells apart lines that look the same, the same way in any file", () => {
    const bank = bankAccount([
      ["2026-12-01", -50],
      ["2026-12-01", 50],
      ["2026-12-01", -50],
      ["2026-12-02", -20],
      ["2026-12-02", -20],
    ]);
    const whole = lineIdentities(bank.file("2026-12-01", "2026-12-02").lines);
    expect(new Set(whole).size).toBe(5);
    expect(lineIdentities(bank.file("2026-12-02", "2026-12-02").lines)).toEqual(whole.slice(3));
  });
});

describe("coverage", () => {
  const file = (start: number, end: number, opening = 1, closing = 2, lastDayPartial = false) => ({
    periodStart: `2026-12-${String(start).padStart(2, "0")}`,
    periodEnd: `2026-12-${String(end).padStart(2, "0")}`,
    lastDayPartial,
    openingPaise: opening,
    closingPaise: closing,
  });
  const gap = (from: number, to: number) => ({
    from: `2026-12-${String(from).padStart(2, "0")}`,
    to: `2026-12-${String(to).padStart(2, "0")}`,
  });

  it.each([
    ["no files", [], []],
    ["next day", [file(1, 7), file(8, 14, 5)], []],
    ["overlap", [file(1, 7), file(5, 14, 5)], []],
    ["a week missing", [file(1, 7), file(15, 20, 5)], [gap(8, 14)]],
    ["a week missing, but no money moved", [file(1, 7, 1, 5), file(15, 20, 5)], []],
    ["given out of order", [file(15, 20, 5), file(1, 7)], [gap(8, 14)]],
    ["filled later", [file(1, 7), file(15, 20, 5), file(7, 15)], []],
    [
      "last day incomplete, next file starts after it",
      [file(1, 7, 1, 2, true), file(8, 14, 5)],
      [gap(7, 7)],
    ],
    ["last day incomplete, next file starts on it", [file(1, 7, 1, 2, true), file(7, 14, 5)], []],
    ["short file inside a long one", [file(1, 14), file(3, 5), file(15, 20, 9)], []],
  ])("%s", (_name, files, gaps) => {
    expect(coverageGaps(files)).toEqual(gaps);
  });

  it("a partial last day is reached but not fully covered", () => {
    const files = [file(1, 7, 1, 2, true)];
    expect(coveredUpTo(files)).toBe("2026-12-07");
    expect(isFullyCovered("2026-12-06", files)).toBe(true);
    expect(isFullyCovered("2026-12-07", files)).toBe(false);
  });
});

describe("cipher.fingerprint", () => {
  const cipher = createCipher({ dataKey: "a1".repeat(32), indexKey: "b2".repeat(32) });
  it("is stable, and differs by value and by domain", () => {
    const f = cipher.fingerprint("statement_line:v1", "x");
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    expect(cipher.fingerprint("statement_line:v1", "x")).toBe(f);
    expect(cipher.fingerprint("statement_line:v1", "y")).not.toBe(f);
    expect(cipher.fingerprint("bank_payee:v1", "x")).not.toBe(f);
    expect(() => cipher.fingerprint("Oops", "x")).toThrow();
  });
});
