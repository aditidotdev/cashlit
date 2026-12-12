import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path of the repository root (this file lives in packages/shared/src). */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Absolute path of a file in the repo-level config/ folder. */
export function configPath(file: string): string {
  return resolve(repoRoot, "config", file);
}
