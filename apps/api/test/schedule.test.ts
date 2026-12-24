import { describe, expect, it } from "vitest";
import { type AppConfig, crossValidate, loadAppConfig } from "../src/config";
import { billsSchema, budgetsSchema, remindersSchema } from "../src/config/reminders";
import { periodBounds } from "../src/ledger/periods";
import {
  billsDue,
  budgetLevel,
  monthlyReportDue,
  nextDue,
  percentUsed,
  previousPeriod,
  weeklyReportDue,
} from "../src/reports/schedule";

const IST = "Asia/Kolkata";
const at = (local: string) => new Date(`${local}:00+05:30`);

describe("weekly report", () => {
  const rule = { enabled: true, time: "20:00", late_days: 3 };
  it.each([
    // 20 December 2026 is a Sunday.
    ["2026-12-20T19:59", null],
    ["2026-12-20T20:00", "2026-12-14"],
    ["2026-12-21T00:10", "2026-12-14"],
    ["2026-12-23T23:59", "2026-12-14"],
    ["2026-12-24T00:00", null],
    ["2027-01-03T21:00", "2026-12-28"],
  ])("%s → week from %s", (now, firstDay) => {
    expect(weeklyReportDue(at(now), rule, IST, "monday")?.firstDay ?? null).toBe(firstDay);
  });
  it("follows the configured week, and can be turned off", () => {
    const saturday = at("2026-12-19T20:00");
    expect(weeklyReportDue(saturday, rule, IST, "sunday")?.firstDay).toBe("2026-12-13");
    expect(
      weeklyReportDue(at("2026-12-20T20:00"), { ...rule, enabled: false }, IST, "monday"),
    ).toBeNull();
  });
});

describe("monthly report", () => {
  const rule = { enabled: true, time: "10:00", late_days: 10 };
  it.each([
    ["2027-01-01T09:59", null],
    ["2027-01-01T10:00", "2026-12-01"],
    ["2027-01-11T23:00", "2026-12-01"],
    ["2027-01-12T00:00", null],
    ["2026-12-31T23:00", null],
  ])("%s → month from %s", (now, firstDay) => {
    expect(monthlyReportDue(at(now), rule, IST)?.firstDay ?? null).toBe(firstDay);
  });
  it("is compared with the month before it", () => {
    const month = periodBounds("month", at("2026-03-15T12:00"), IST);
    expect(previousPeriod(month, IST, "monday")).toMatchObject({
      firstDay: "2026-02-01",
      lastDay: "2026-02-28",
    });
  });
});

describe("budgets", () => {
  const month = periodBounds("month", at("2026-12-10T12:00"), IST);
  const rule = { warn_percent: 70, ahead_points: 15 };
  it.each([
    [70, "2026-12-12", "warn"], // 39% of the month gone
    [69, "2026-12-12", null],
    [75, "2026-12-25", null], // on track
    [96, "2026-12-25", "warn"],
    [99, "2026-12-31", null],
    [100, "2026-12-31", "over"],
    [250, "2026-12-01", "over"],
  ])("%i%% on %s → %s", (percent, day, level) => {
    expect(budgetLevel(percent, day, month, rule)).toBe(level);
  });
  it("rounds down, so 100% means used up", () => {
    expect(percentUsed(499_999, 500_000)).toBe(99);
    expect(percentUsed(500_000, 500_000)).toBe(100);
    expect(percentUsed(0, 1)).toBe(0);
  });
});

describe("bills", () => {
  const due = (
    today: string,
    { day, notice_days, months }: { day: number; notice_days: number; months?: number[] },
    late = 3,
  ) =>
    billsDue(
      today,
      [
        {
          id: "b",
          name: "B",
          day,
          noticeDays: notice_days,
          amountPaise: null,
          months: months ?? null,
        },
      ],
      late,
    ).map((b) => [b.dueDay, b.daysLeft]);
  it("from the notice until a few days after", () => {
    const rent = { day: 5, notice_days: 2 };
    expect(due("2026-12-02", rent)).toEqual([]);
    expect(due("2026-12-03", rent)).toEqual([["2026-12-05", 2]]);
    expect(due("2026-12-08", rent)).toEqual([["2026-12-05", -3]]);
    expect(due("2026-12-09", rent)).toEqual([]);
  });
  it("across the end of a month and a year", () => {
    expect(due("2026-12-31", { day: 1, notice_days: 3 })).toEqual([["2027-01-01", 1]]);
    expect(due("2027-01-01", { day: 31, notice_days: 0 })).toEqual([["2026-12-31", -1]]);
  });
  it("the 31st is the last day of a shorter month", () => {
    expect(due("2027-02-28", { day: 31, notice_days: 0 })).toEqual([["2027-02-28", 0]]);
    expect(due("2028-02-28", { day: 30, notice_days: 1 })).toEqual([["2028-02-29", 1]]);
  });
  it("next due date, today or later", () => {
    expect(nextDue("2026-12-05", { day: 5, months: null })).toBe("2026-12-05");
    expect(nextDue("2026-12-06", { day: 5, months: null })).toBe("2027-01-05");
    expect(nextDue("2027-02-01", { day: 31, months: null })).toBe("2027-02-28");
    expect(nextDue("2027-03-21", { day: 20, months: [3] })).toBe("2028-03-20");
    expect(nextDue("2027-01-10", { day: 1, months: [4, 10] })).toBe("2027-04-01");
  });
  it("only in its months", () => {
    const yearly = { day: 20, notice_days: 10, months: [3] };
    expect(due("2027-03-12", yearly)).toEqual([["2027-03-20", 8]]);
    expect(due("2027-04-12", yearly)).toEqual([]);
  });
});

describe("config", () => {
  const cfg = (slug: string): AppConfig => ({
    ...loadAppConfig(),
    budgets: { monthly_paise: { [slug]: 100 } },
  });
  it("a budget needs a top-level spending category", () => {
    expect(() => crossValidate(cfg("eating_out"))).not.toThrow();
    for (const slug of ["electricity", "income", "nope"]) {
      expect(() => crossValidate(cfg(slug))).toThrow(/not a top-level spending category/);
    }
  });
  it("budgets.yaml and bills.yaml may be missing", () => {
    const { budgets, bills } = loadAppConfig((file) =>
      file === "budgets.yaml" || file === "bills.yaml" ? "/nowhere.yaml" : `config/${file}`,
    );
    expect([budgets, bills]).toEqual([{ monthly_paise: {} }, { bills: {} }]);
  });
  it("refuses amounts that aren't whole paise, and impossible days", () => {
    expect(budgetsSchema.safeParse({ monthly_paise: { food: 10.5 } }).success).toBe(false);
    expect(budgetsSchema.safeParse({ monthly_paise: { food: 0 } }).success).toBe(false);
    const bill = (over: object) =>
      billsSchema.safeParse({ bills: { b: { name: "B", day: 5, notice_days: 2, ...over } } })
        .success;
    expect(bill({})).toBe(true);
    expect(bill({ day: 32 })).toBe(false);
    expect(bill({ months: [3, 3] })).toBe(false);
    expect(remindersSchema.safeParse({}).success).toBe(false);
  });
});
