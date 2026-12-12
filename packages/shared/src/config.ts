import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "yaml";
import type { z } from "zod";

/**
 * Reads a YAML config file and validates it against a zod schema.
 * Config files hold rules, not secrets, so errors may name the file and fields.
 */
export function loadYamlConfig<S extends z.ZodType>(path: string, schema: S): z.infer<S> {
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read config ${basename(path)}: ${(err as Error).message}`);
  }
  return parseConfig(raw, schema, basename(path));
}

/** Validates already-parsed config data; throws one error listing every problem. */
export function parseConfig<S extends z.ZodType>(
  raw: unknown,
  schema: S,
  label: string,
): z.infer<S> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid config ${label}:\n${problems}`);
  }
  return result.data;
}
