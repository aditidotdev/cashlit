import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { configPath } from "./paths";

/**
 * Log redaction driven by config/redaction.yaml.
 * The Python twin is services/parser/src/cashlit_parser/redaction.py; both
 * must pass config/redaction.cases.yaml.
 */

const rulesSchema = z.object({
  replacement: z.string().includes("{name}"),
  sensitive_keys: z.object({
    exact: z.array(z.string()),
    contains: z.array(z.string()),
  }),
  patterns: z.array(
    z.object({
      name: z.string().min(1),
      regex: z.string().min(1),
      flags: z.literal("i").optional(),
    }),
  ),
});

export type RedactionRules = z.infer<typeof rulesSchema>;

export interface Redactor {
  isSensitiveKey(key: string): boolean;
  redactString(value: string): string;
  /** Returns a redacted deep copy. Never mutates the input. */
  redactValue<T>(value: T): T;
}

const MAX_DEPTH = 8;

export function loadRedactionRules(path = configPath("redaction.yaml")): RedactionRules {
  return rulesSchema.parse(parse(readFileSync(path, "utf8")));
}

export function createRedactor(rules: RedactionRules): Redactor {
  const exact = new Set(rules.sensitive_keys.exact.map((k) => k.toLowerCase()));
  const contains = rules.sensitive_keys.contains.map((k) => k.toLowerCase());
  const patterns = rules.patterns.map((p) => ({
    regex: new RegExp(p.regex, `g${p.flags ?? ""}`),
    replacement: rules.replacement.replace("{name}", p.name),
  }));
  const keyReplacement = rules.replacement.replace("{name}", "key");

  const isSensitiveKey = (key: string): boolean => {
    const k = key.toLowerCase();
    return exact.has(k) || contains.some((part) => k.includes(part));
  };

  const redactString = (value: string): string =>
    patterns.reduce((out, p) => out.replace(p.regex, p.replacement), value);

  const walk = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
    if (typeof value === "string") return redactString(value);
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_DEPTH) return "[REDACTED:too_deep]";
    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (value instanceof Error) {
      return {
        type: value.name,
        message: redactString(value.message),
        ...(value.stack ? { stack: redactString(value.stack) } : {}),
      };
    }
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, seen));

    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? keyReplacement : walk(inner, depth + 1, seen);
    }
    return out;
  };

  return {
    isSensitiveKey,
    redactString,
    redactValue: <T>(value: T): T => walk(value, 0, new WeakSet()) as T,
  };
}

let defaultRedactor: Redactor | undefined;

/** The redactor built from config/redaction.yaml (loaded once). */
export function getRedactor(): Redactor {
  defaultRedactor ??= createRedactor(loadRedactionRules());
  return defaultRedactor;
}

/** Redact any value (string, object, array, Error) using the default rules. */
export function redact<T>(value: T): T {
  return getRedactor().redactValue(value);
}
