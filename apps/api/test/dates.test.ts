import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../src/config";
import { parseDateText } from "../src/ledger/dates";
import { isoDay } from "../src/ledger/periods";

const words = loadAppConfig().quicklog;
const SUNDAY = new Date("2026-12-13T08:30:00Z"); // 13 Dec 2026, 14:00 IST
const parse = (text: string, now = SUNDAY) => {
  const date = parseDateText(text, now, "Asia/Kolkata", words);
  return date && isoDay(date);
};

describe("parseDateText", () => {
  it.each([
    ["today", "2026-12-13"],
    ["Yesterday", "2026-12-12"],
    ["kal", "2026-12-12"],
    ["parso", "2026-12-11"],
    ["day before yesterday", "2026-12-11"],
    ["10/12", "2026-12-10"],
    ["1-12", "2026-12-01"],
    ["10.12", "2026-12-10"],
    ["10.12.26", "2026-12-10"],
    ["29/02/2028", "2028-02-29"],
    [" 13/12 ", "2026-12-13"],
    ["2026-12-10", "2026-12-10"],
    ["10 dec", "2026-12-10"],
    ["Dec 10th", "2026-12-10"],
    ["10-Dec-2026", "2026-12-10"],
    ["10 December 2025", "2025-12-10"],
    ["on fri", "2026-12-11"],
    ["SUNDAY", "2026-12-13"],
    ["last sunday", "2026-12-06"],
    ["last mon", "2026-12-07"],
    ["20 days ago", "2026-11-23"],
  ])("%j", (text, date) => {
    expect(parse(text)).toBe(date);
  });

  it("without a year, a date later than today means last year", () => {
    const january = new Date("2027-01-05T08:30:00Z");
    expect(parse("28/12", january)).toBe("2026-12-28");
    expect(parse("28 dec", january)).toBe("2026-12-28");
    expect(parse("20/12")).toBe("2025-12-20");
  });

  it("uses the day in India, not in UTC", () => {
    // 13 Dec 19:00 UTC is already Monday 14 Dec, 00:30 IST.
    const monday = new Date("2026-12-13T19:00:00Z");
    expect(parse("monday", monday)).toBe("2026-12-14");
    expect(parse("sunday", monday)).toBe("2026-12-13");
  });

  it.each([
    ...["31/02", "29/02/2027", "0/12", "12/13", "31 feb", "32 dec", "10/12/1"],
    ...["tomorrow", "abc", "", "dec", "fri", "10", "constructor", "10 dec chai", "10/12 11/12"],
  ])("rejects %j", (text) => {
    expect(parse(text)).toBeNull();
  });
});
