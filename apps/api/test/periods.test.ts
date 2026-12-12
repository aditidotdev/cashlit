import { describe, expect, it } from "vitest";
import {
  localDate,
  parseDateText,
  periodBounds,
  shiftLocalDays,
  startOfLocalDay,
  withLocalDate,
} from "../src/ledger/periods";

const IST = "Asia/Kolkata";
const iso = (d: Date) => d.toISOString();

describe("IST day boundaries", () => {
  it("23:59 IST is still the same day; 00:01 IST is the next", () => {
    // 13 Dec 23:59 IST = 13 Dec 18:29 UTC; 14 Dec 00:01 IST = 13 Dec 18:31 UTC
    expect(localDate(new Date("2026-12-13T18:29:00Z"), IST)).toEqual({
      year: 2026,
      month: 12,
      day: 13,
    });
    expect(localDate(new Date("2026-12-13T18:31:00Z"), IST)).toEqual({
      year: 2026,
      month: 12,
      day: 14,
    });
  });

  it("local midnight in IST is 18:30 UTC the day before", () => {
    expect(iso(startOfLocalDay({ year: 2026, month: 12, day: 14 }, IST))).toBe(
      "2026-12-13T18:30:00.000Z",
    );
  });
});

describe("periodBounds", () => {
  // Sunday 13 Dec 2026, 10:00 IST
  const sunday = new Date("2026-12-13T04:30:00Z");

  it("today", () => {
    const b = periodBounds("today", sunday, IST);
    expect([iso(b.start), iso(b.end)]).toEqual([
      "2026-12-12T18:30:00.000Z",
      "2026-12-13T18:30:00.000Z",
    ]);
    expect([b.firstDay, b.lastDay]).toEqual(["2026-12-13", "2026-12-13"]);
  });

  it("today, just after IST midnight, is the new day (not the UTC day)", () => {
    const b = periodBounds("today", new Date("2026-12-13T18:31:00Z"), IST);
    expect(b.firstDay).toBe("2026-12-14");
  });

  it("week starts on Monday even when today is Sunday", () => {
    const b = periodBounds("week", sunday, IST, "monday");
    expect([b.firstDay, b.lastDay]).toEqual(["2026-12-07", "2026-12-13"]);
    expect(iso(b.start)).toBe("2026-12-06T18:30:00.000Z");
    expect(iso(b.end)).toBe("2026-12-13T18:30:00.000Z");
  });

  it("week on a Monday starts that same day", () => {
    const monday = new Date("2026-12-14T04:30:00Z");
    expect(periodBounds("week", monday, IST).firstDay).toBe("2026-12-14");
  });

  it("week can start on Sunday", () => {
    expect(periodBounds("week", sunday, IST, "sunday").firstDay).toBe("2026-12-13");
  });

  it("week across a month and year end", () => {
    const b = periodBounds("week", new Date("2026-12-31T06:00:00Z"), IST); // Thu 31 Dec
    expect([b.firstDay, b.lastDay]).toEqual(["2026-12-28", "2027-01-03"]);
  });

  it("month", () => {
    const b = periodBounds("month", sunday, IST);
    expect([b.firstDay, b.lastDay]).toEqual(["2026-12-01", "2026-12-31"]);
    expect(iso(b.start)).toBe("2026-11-30T18:30:00.000Z");
    expect(iso(b.end)).toBe("2026-12-31T18:30:00.000Z");
  });

  it("31 Jan 23:00 IST is January; 1 Feb 00:30 IST is February", () => {
    expect(periodBounds("month", new Date("2027-01-31T17:30:00Z"), IST).firstDay).toBe(
      "2027-01-01",
    );
    expect(periodBounds("month", new Date("2027-01-31T19:00:00Z"), IST).firstDay).toBe(
      "2027-02-01",
    );
  });

  it("February in a leap year has 29 days", () => {
    const b = periodBounds("month", new Date("2028-02-10T06:00:00Z"), IST);
    expect(b.lastDay).toBe("2028-02-29");
    expect(iso(b.end)).toBe("2028-02-29T18:30:00.000Z");
  });

  it("December rolls into January", () => {
    const b = periodBounds("month", new Date("2026-12-31T18:00:00Z"), IST); // 31 Dec 23:30 IST
    expect([b.firstDay, b.lastDay]).toEqual(["2026-12-01", "2026-12-31"]);
  });

  it("handles a daylight-saving zone (a 23-hour day)", () => {
    // Europe/London springs forward on 29 Mar 2026
    const b = periodBounds("today", new Date("2026-03-29T12:00:00Z"), "Europe/London");
    expect(iso(b.start)).toBe("2026-03-29T00:00:00.000Z");
    expect(iso(b.end)).toBe("2026-03-29T23:00:00.000Z");
  });
});

describe("shiftLocalDays", () => {
  it("yesterday keeps the local time of day", () => {
    // 14 Dec 00:30 IST → 13 Dec 00:30 IST
    expect(iso(shiftLocalDays(new Date("2026-12-13T19:00:00Z"), 1, IST))).toBe(
      "2026-12-12T19:00:00.000Z",
    );
  });

  it("zero days is unchanged", () => {
    const now = new Date("2026-12-13T04:30:00Z");
    expect(iso(shiftLocalDays(now, 0, IST))).toBe(iso(now));
  });
});

describe("parseDateText", () => {
  const words = { today: 0, yesterday: 1, kal: 1 };
  const sunday = new Date("2026-12-13T08:30:00Z"); // 13 Dec 2026, 14:00 IST
  const jan = new Date("2027-01-05T08:30:00Z");
  const parse = (text: string, now = sunday) => parseDateText(text, now, IST, words);

  it.each([
    ["today", { year: 2026, month: 12, day: 13 }],
    ["Yesterday", { year: 2026, month: 12, day: 12 }],
    ["kal", { year: 2026, month: 12, day: 12 }],
    ["10/12", { year: 2026, month: 12, day: 10 }],
    ["1-12", { year: 2026, month: 12, day: 1 }],
    ["10.12.26", { year: 2026, month: 12, day: 10 }],
    ["29/02/2028", { year: 2028, month: 2, day: 29 }],
    [" 13/12 ", { year: 2026, month: 12, day: 13 }],
  ])("%j", (text, date) => {
    expect(parse(text)).toEqual(date);
  });

  it("without a year, a date later than today means last year", () => {
    expect(parseDateText("28/12", jan, IST, words)).toEqual({ year: 2026, month: 12, day: 28 });
    expect(parse("20/12")).toEqual({ year: 2025, month: 12, day: 20 });
  });

  it.each(["31/02", "29/02/2027", "0/12", "12/13", "tomorrow", "10/12/1", "abc", ""])(
    "rejects %j",
    (text) => {
      expect(parse(text)).toBeNull();
    },
  );
});

describe("withLocalDate", () => {
  it("moves to another date and keeps the IST time of day", () => {
    // 13 Dec 00:30 IST → 10 Dec 00:30 IST
    const moved = withLocalDate(
      new Date("2026-12-12T19:00:00Z"),
      { year: 2026, month: 12, day: 10 },
      IST,
    );
    expect(iso(moved)).toBe("2026-12-09T19:00:00.000Z");
  });
});
