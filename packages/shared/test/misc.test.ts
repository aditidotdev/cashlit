import { describe, expect, it } from "vitest";
import { z } from "zod";
import { formatIST, hashForLog, parseEnv } from "../src";

describe("formatIST", () => {
  it("converts UTC to IST (+05:30)", () => {
    expect(formatIST("2026-12-12T12:35:00Z")).toBe("12 Dec 2026, 6:05 pm IST");
  });
  it("crosses midnight correctly", () => {
    expect(formatIST(new Date("2026-12-31T20:00:00Z"))).toBe("1 Jan 2027, 1:30 am IST");
  });
  it("rejects invalid dates", () => {
    expect(() => formatIST("not a date")).toThrow();
  });
});

describe("hashForLog", () => {
  const key = "k".repeat(32);
  it("is stable, short and keyed", () => {
    expect(hashForLog(123456789, key)).toBe(hashForLog("123456789", key));
    expect(hashForLog(123456789, key)).toHaveLength(12);
    expect(hashForLog(123456789, key)).not.toBe(hashForLog(123456789, "x".repeat(32)));
  });
  it("refuses a weak key", () => {
    expect(() => hashForLog(1, "short")).toThrow();
  });
});

describe("parseEnv", () => {
  const schema = z.object({ SECRET_TOKEN: z.string().min(10), PORT: z.coerce.number() });
  it("returns typed values", () => {
    expect(parseEnv(schema, { SECRET_TOKEN: "abcdefghijk", PORT: "3000" })).toEqual({
      SECRET_TOKEN: "abcdefghijk",
      PORT: 3000,
    });
  });
  it("names missing variables without echoing values", () => {
    try {
      parseEnv(schema, { SECRET_TOKEN: "leakyvalue", PORT: "x" });
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("SECRET_TOKEN");
      expect(msg).toContain("PORT");
      expect(msg).not.toContain("leakyvalue");
    }
  });
});
