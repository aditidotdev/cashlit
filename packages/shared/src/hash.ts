import { createHmac } from "node:crypto";

/**
 * Keyed, truncated hash for putting an identifier in logs (e.g. a stranger's
 * Telegram ID). Keyed with LOG_HASH_KEY so short IDs can't be brute-forced
 * back from the log.
 */
export function hashForLog(value: string | number, key: string): string {
  if (key.length < 16) throw new Error("hash key too short");
  return createHmac("sha256", key).update(String(value)).digest("hex").slice(0, 12);
}
