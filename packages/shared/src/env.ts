import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { z } from "zod";
import { repoRoot } from "./paths";

let loaded = false;

/** Loads the repo-root .env once (existing process env vars win). */
export function loadDotEnv(): void {
  if (loaded) return;
  loaded = true;
  const file = resolve(repoRoot, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/**
 * Validates environment variables against a zod schema and fails fast.
 * Error messages name the variables only, never their values.
 */
export function parseEnv<S extends z.ZodType>(
  schema: S,
  source: NodeJS.ProcessEnv = process.env,
): z.infer<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid or missing environment variables (see .env.example):\n${problems}`);
  }
  return result.data;
}
