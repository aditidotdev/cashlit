import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { formatIST, hashForLog, loadYamlConfig, parseEnv } from "../src";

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
      parseEnv(schema, { SECRET_TOKEN: "leaky", PORT: "x" });
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain("SECRET_TOKEN");
      expect(msg).toContain("PORT");
      expect(msg).not.toContain("leaky");
    }
  });
});

describe("loadYamlConfig", () => {
  const schema = z.strictObject({ name: z.string(), count: z.number().int() });
  const dir = mkdtempSync(join(tmpdir(), "cashlit-config-"));

  it("parses and validates a YAML file", () => {
    const file = join(dir, "ok.yaml");
    writeFileSync(file, "name: chai\ncount: 2\n");
    expect(loadYamlConfig(file, schema)).toEqual({ name: "chai", count: 2 });
  });

  it("names the file and every bad field", () => {
    const file = join(dir, "bad.yaml");
    writeFileSync(file, "name: 5\ncount: 1.5\n");
    expect(() => loadYamlConfig(file, schema)).toThrow(
      /Invalid config bad\.yaml[\s\S]*name[\s\S]*count/,
    );
  });

  it("reports a missing file clearly", () => {
    expect(() => loadYamlConfig(join(dir, "missing.yaml"), schema)).toThrow(
      /Cannot read config missing\.yaml/,
    );
  });
});
