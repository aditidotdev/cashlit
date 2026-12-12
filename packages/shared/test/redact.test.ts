import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { configPath, getRedactor, redact } from "../src";

interface Cases {
  strings: { name: string; input: string; expected: string }[];
  keys: { key: string; sensitive: boolean }[];
  objects: { name: string; input: unknown; expected: unknown }[];
}

const cases = parse(readFileSync(configPath("redaction.cases.yaml"), "utf8")) as Cases;
const redactor = getRedactor();

describe("redaction (shared cases with Python)", () => {
  it.each(cases.strings)("string: $name", ({ input, expected }) => {
    expect(redactor.redactString(input)).toBe(expected);
  });

  it.each(cases.keys)("key: $key → sensitive=$sensitive", ({ key, sensitive }) => {
    expect(redactor.isSensitiveKey(key)).toBe(sensitive);
  });

  it.each(cases.objects)("object: $name", ({ input, expected }) => {
    expect(redact(input)).toEqual(expected);
  });
});

describe("redaction (TS-specific)", () => {
  it("does not mutate the input", () => {
    const input = { sms: "A/C X1234", nested: { detail: "a.b@okaxis" } };
    const copy = structuredClone(input);
    redact(input);
    expect(input).toEqual(copy);
  });

  it("redacts Error messages and stacks", () => {
    const out = redact(new Error("failed for ramesh.k@okaxis")) as unknown as Record<
      string,
      string
    >;
    expect(out.message).toBe("failed for [REDACTED:upi_id]");
    expect(out.stack).not.toContain("okaxis");
  });

  it("handles circular references", () => {
    const a: Record<string, unknown> = { event: "x" };
    a.self = a;
    expect(redact(a)).toEqual({ event: "x", self: "[Circular]" });
  });

  it("is stable across repeated calls (global regex state)", () => {
    expect(redact("9876543210")).toBe("[REDACTED:phone]");
    expect(redact("9876543210")).toBe("[REDACTED:phone]");
  });
});
