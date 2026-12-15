import { z } from "zod";

/** Stable identifier used in config and the database: lower_snake_case. */
export const slug = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, "must be lower_snake_case, 1-40 chars, starting with a letter");

/** A single lower-case word the parser matches against (no spaces). */
export const word = z
  .string()
  .min(1)
  .max(30)
  .refine((w) => w === w.toLowerCase() && !/\s/.test(w), "must be one lower-case word");

/** "20:00" */
export const clockTime = z
  .string()
  .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "must be HH:MM, 24-hour");

/** Reports the first repeated value in a list, or undefined. */
export function firstDuplicate<T>(values: readonly T[]): T | undefined {
  const seen = new Set<T>();
  for (const v of values) {
    if (seen.has(v)) return v;
    seen.add(v);
  }
  return undefined;
}
